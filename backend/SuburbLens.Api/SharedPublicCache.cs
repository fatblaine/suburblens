using System.Collections.Concurrent;
using System.Text.Json;
using StackExchange.Redis;

public interface IPublicCacheStore
{
    Task<string?> GetAsync(string key);
    Task SetAsync(string key, string json, TimeSpan ttl);
}

public sealed class RedisPublicCacheStore(Func<Task<IDatabase?>> database) : IPublicCacheStore
{
    public async Task<string?> GetAsync(string key)
    {
        var db = await database() ?? throw new InvalidOperationException("Redis is not configured");
        var value = await db.StringGetAsync(key);
        return value.HasValue ? value.ToString() : null;
    }

    public async Task SetAsync(string key, string json, TimeSpan ttl)
    {
        var db = await database() ?? throw new InvalidOperationException("Redis is not configured");
        await db.StringSetAsync(key, json, ttl);
    }
}

public sealed class SharedPublicCache(
    IPublicCacheStore store, string environment, string revision,
    ILogger<SharedPublicCache> logger, TimeSpan? operationTimeout = null)
{
    public const string Header = "X-SuburbLens-Cache";
    public static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly TimeSpan timeout = operationTimeout ?? TimeSpan.FromMilliseconds(250);
    private readonly ConcurrentDictionary<string, TaskCompletionSource<(string? Json, string Status)>> pending = new();
    private long retryAfterTicks;

    public string Key(string resource, string identity)
        => $"suburblens:{environment}:public:v1:{revision}:{resource}:{identity}";

    public async Task<(string? Json, string Status)> GetOrCreateAsync(
        string resource, string identity, TimeSpan ttl, Func<Task<string?>> load)
    {
        var values = await GetManyOrCreateAsync(resource, [identity], ttl, async _ =>
        {
            var json = await load();
            return json is null ? new Dictionary<string, string>() : new() { [identity] = json };
        });
        return values[identity];
    }

    // Single and batch tenure requests share the same per-SAL entries and in-flight work.
    public async Task<Dictionary<string, (string? Json, string Status)>> GetManyOrCreateAsync(
        string resource, IEnumerable<string> identities, TimeSpan ttl,
        Func<string[], Task<Dictionary<string, string>>> load)
    {
        var ids = identities.Distinct(StringComparer.Ordinal).ToArray();
        var reads = await Task.WhenAll(ids.Select(async id => (Id: id, Value: await ReadAsync(Key(resource, id)))));
        var results = new Dictionary<string, (string? Json, string Status)>();
        var owners = new Dictionary<string, TaskCompletionSource<(string? Json, string Status)>>();
        var waits = new Dictionary<string, Task<(string? Json, string Status)>>();
        foreach (var (id, value) in reads)
        {
            if (value is not null) { results[id] = (value, "HIT"); continue; }
            var completion = new TaskCompletionSource<(string? Json, string Status)>(TaskCreationOptions.RunContinuationsAsynchronously);
            var shared = pending.GetOrAdd(Key(resource, id), completion);
            waits[id] = shared.Task;
            if (ReferenceEquals(completion, shared)) owners[id] = completion;
        }

        if (owners.Count > 0)
        {
            try
            {
                var loaded = await load(owners.Keys.ToArray());
                await Task.WhenAll(owners.Select(async pair =>
                {
                    loaded.TryGetValue(pair.Key, out var json);
                    var stored = json is not null && await WriteAsync(Key(resource, pair.Key), json, ttl);
                    pair.Value.SetResult((json, stored ? "MISS" : "BYPASS"));
                }));
            }
            catch (Exception ex)
            {
                foreach (var completion in owners.Values) completion.TrySetException(ex);
            }
            finally
            {
                foreach (var id in owners.Keys) pending.TryRemove(Key(resource, id), out _);
            }
        }

        // Observe every task, including failed loads, before propagating an error.
        var completed = await Task.WhenAll(waits.Select(async pair => (Id: pair.Key, Value: await pair.Value)));
        foreach (var (id, value) in completed) results[id] = value;
        return results;
    }

    private async Task<string?> ReadAsync(string key)
    {
        if (DateTime.UtcNow.Ticks < Interlocked.Read(ref retryAfterTicks)) return null;
        try
        {
            var json = await store.GetAsync(key).WaitAsync(timeout);
            if (json is not null)
            {
                using var document = JsonDocument.Parse(json);
                if (document.RootElement.ValueKind is not (JsonValueKind.Object or JsonValueKind.Array)) return null;
            }
            return json;
        }
        catch (JsonException) { return null; }
        catch (Exception ex) { Unavailable(ex); return null; }
    }

    private async Task<bool> WriteAsync(string key, string json, TimeSpan ttl)
    {
        if (DateTime.UtcNow.Ticks < Interlocked.Read(ref retryAfterTicks)) return false;
        try { await store.SetAsync(key, json, ttl).WaitAsync(timeout); return true; }
        catch (Exception ex) { Unavailable(ex); return false; }
    }

    private void Unavailable(Exception ex)
    {
        var now = DateTime.UtcNow.Ticks;
        var previous = Interlocked.Exchange(ref retryAfterTicks, now + TimeSpan.FromSeconds(15).Ticks);
        if (previous <= now) logger.LogWarning("Public Redis cache unavailable ({Failure}); using database for 15 seconds", ex.GetType().Name);
    }

    public static string CombinedStatus(IEnumerable<string> statuses)
    {
        var values = statuses.ToArray();
        return values.Contains("BYPASS") ? "BYPASS" : values.Contains("MISS") ? "MISS" : "HIT";
    }

    public Func<EndpointFilterInvocationContext, EndpointFilterDelegate, ValueTask<object?>> Filter(
        string resource, TimeSpan ttl, Func<HttpContext, string>? identity = null)
        => async (context, next) =>
        {
            var id = identity?.Invoke(context.HttpContext) ?? context.HttpContext.Request.RouteValues["salCode"]?.ToString();
            if (id is null || identity is null && (id.Length != 5 || id.Any(c => c is < '0' or > '9')))
                return Results.BadRequest(new { error = "salCode must contain five digits" });

            object? original = null;
            var (json, status) = await GetOrCreateAsync(resource, id, ttl, async () =>
            {
                original = await next(context);
                return original is IStatusCodeHttpResult { StatusCode: 200 } && original is IValueHttpResult { Value: not null } value
                    ? JsonSerializer.Serialize(value.Value, JsonOptions) : null;
            });
            context.HttpContext.Response.Headers[Header] = status;
            return json is not null ? Results.Content(json, "application/json") : original ?? await next(context);
        };
}
