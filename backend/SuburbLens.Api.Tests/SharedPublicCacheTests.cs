using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;

namespace SuburbLens.Api.Tests;

public class SharedPublicCacheTests
{
    private sealed class Store : IPublicCacheStore
    {
        public readonly ConcurrentDictionary<string, (string Json, TimeSpan Ttl, DateTime Until)> Values = new();
        public int Reads;
        public bool FailRead;
        public bool FailWrite;
        public bool Stall;
        public Task<string?> GetAsync(string key)
        {
            Interlocked.Increment(ref Reads);
            if (FailRead) throw new IOException("offline");
            if (Stall) return new TaskCompletionSource<string?>().Task;
            return Task.FromResult(Values.TryGetValue(key, out var value) && value.Until > DateTime.UtcNow ? value.Json : null);
        }
        public Task SetAsync(string key, string json, TimeSpan ttl)
        {
            if (FailWrite) throw new IOException("offline");
            Values[key] = (json, ttl, DateTime.UtcNow + ttl);
            return Task.CompletedTask;
        }
    }

    private static SharedPublicCache Cache(Store store, string env = "test", string revision = "r1", TimeSpan? timeout = null)
        => new(store, env, revision, NullLogger<SharedPublicCache>.Instance, timeout);
    private static readonly TimeSpan ProfileTtl = TimeSpan.FromDays(1);

    [Fact]
    public async Task Separate_instances_and_users_share_redis_entries()
    {
        var store = new Store();
        var first = Cache(store);
        var second = Cache(store);
        var loads = 0;
        Task<string?> Load() { loads++; return Task.FromResult<string?>("[{\"salCode\":\"10001\"}]"); }
        var miss = await first.GetOrCreateAsync("popular", "sydney-melbourne:8:2026-12", TimeSpan.FromMinutes(30), Load);
        var hit = await second.GetOrCreateAsync("popular", "sydney-melbourne:8:2026-12", TimeSpan.FromMinutes(30), Load);
        Assert.Equal("MISS", miss.Status);
        Assert.Equal("HIT", hit.Status);
        Assert.Equal(miss.Json, hit.Json);
        Assert.Equal(1, loads);
        Assert.Equal(TimeSpan.FromMinutes(30), Assert.Single(store.Values).Value.Ttl);
    }

    [Fact]
    public async Task Batch_reuses_singles_and_populates_the_same_per_sal_keys()
    {
        var store = new Store();
        var cache = Cache(store);
        await cache.GetOrCreateAsync("tenure", "10001", ProfileTtl, () => Task.FromResult<string?>("{\"salCode\":\"10001\"}"));
        var batch = await cache.GetManyOrCreateAsync("tenure", ["10001", "10002", "10002"], ProfileTtl, missing =>
        {
            Assert.Equal(["10002"], missing);
            return Task.FromResult(new Dictionary<string, string> { ["10002"] = "{\"salCode\":\"10002\"}" });
        });
        Assert.Equal(2, batch.Count);
        Assert.Equal("HIT", batch["10001"].Status);
        Assert.Equal("MISS", batch["10002"].Status);
        var single = await Cache(store).GetOrCreateAsync("tenure", "10002", ProfileTtl, () => throw new Exception("Unexpected database query"));
        Assert.Equal("HIT", single.Status);
        Assert.All(store.Values.Values, value => Assert.Equal(ProfileTtl, value.Ttl));
    }

    [Fact]
    public async Task Concurrent_single_and_batch_requests_merge_the_same_database_load()
    {
        var cache = Cache(new Store());
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = cache.GetOrCreateAsync("tenure", "10001", ProfileTtl, async () =>
        {
            started.SetResult(); await finish.Task; return "{\"salCode\":\"10001\"}";
        });
        await started.Task;
        var batch = cache.GetManyOrCreateAsync("tenure", ["10001", "10002"], ProfileTtl, missing =>
        {
            Assert.Equal(["10002"], missing);
            return Task.FromResult(new Dictionary<string, string> { ["10002"] = "{}" });
        });
        finish.SetResult();
        await first;
        Assert.Equal(2, (await batch).Count);
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public async Task Redis_failures_return_fresh_data_and_temporarily_skip_redis(bool failRead, bool failWrite)
    {
        var store = new Store { FailRead = failRead, FailWrite = failWrite };
        var cache = Cache(store);
        var value = await cache.GetOrCreateAsync("language", "10001", ProfileTtl, () => Task.FromResult<string?>("{}"));
        Assert.Equal("BYPASS", value.Status);
        Assert.Equal("{}", value.Json);
        var reads = store.Reads;
        await cache.GetOrCreateAsync("education", "10001", ProfileTtl, () => Task.FromResult<string?>("{}"));
        Assert.Equal(reads, store.Reads);
    }

    [Fact]
    public async Task Slow_redis_is_bounded_by_timeout()
    {
        var cache = Cache(new Store { Stall = true }, timeout: TimeSpan.FromMilliseconds(20));
        var value = await cache.GetOrCreateAsync("distances", "10001", ProfileTtl, () => Task.FromResult<string?>("{}"))
            .WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Equal("BYPASS", value.Status);
    }

    [Theory]
    [InlineData("invalid json")]
    [InlineData("null")]
    public async Task Expired_or_corrupt_entries_are_rebuilt(string json)
    {
        var store = new Store();
        var cache = Cache(store);
        var key = cache.Key("language", "10001");
        store.Values[key] = (json, ProfileTtl, DateTime.UtcNow.AddDays(1));
        var value = await cache.GetOrCreateAsync("language", "10001", ProfileTtl, () => Task.FromResult<string?>("{}"));
        Assert.Equal("MISS", value.Status);
        store.Values[key] = ("{}", ProfileTtl, DateTime.UtcNow.AddSeconds(-1));
        value = await cache.GetOrCreateAsync("language", "10001", ProfileTtl, () => Task.FromResult<string?>("{\"updated\":true}"));
        Assert.Contains("updated", value.Json);
    }

    [Fact]
    public async Task Missing_data_and_failed_loads_are_not_cached_or_left_in_flight()
    {
        var store = new Store();
        var cache = Cache(store);
        Assert.Null((await cache.GetOrCreateAsync("tenure", "10001", ProfileTtl, () => Task.FromResult<string?>(null))).Json);
        await Assert.ThrowsAsync<IOException>(() => cache.GetOrCreateAsync("tenure", "10001", ProfileTtl, () => throw new IOException("database offline")));
        Assert.Empty(store.Values);
        Assert.Equal("MISS", (await cache.GetOrCreateAsync("tenure", "10001", ProfileTtl, () => Task.FromResult<string?>("{}"))).Status);
    }

    [Fact]
    public void Keys_isolate_environment_revision_resource_sal_and_month()
    {
        var cache = Cache(new Store());
        var key = cache.Key("tenure", "10001");
        Assert.NotEqual(key, Cache(new Store(), "prod").Key("tenure", "10001"));
        Assert.NotEqual(key, Cache(new Store(), revision: "r2").Key("tenure", "10001"));
        Assert.NotEqual(key, cache.Key("language", "10001"));
        Assert.NotEqual(key, cache.Key("tenure", "10002"));
        Assert.NotEqual(cache.Key("popular", "2026-12"), cache.Key("popular", "2027-01"));
    }

    [Theory]
    [InlineData(200, true)]
    [InlineData(404, false)]
    [InlineData(500, false)]
    public async Task Endpoint_filter_caches_only_success_and_preserves_camel_case(int status, bool cached)
    {
        var store = new Store();
        var cache = Cache(store);
        var http = new DefaultHttpContext();
        http.Request.RouteValues["salCode"] = "10001";
        var context = EndpointFilterInvocationContext.Create(http);
        var filter = cache.Filter("language", ProfileTtl);
        var calls = 0;
        ValueTask<object?> Next(EndpointFilterInvocationContext _) { calls++; return ValueTask.FromResult<object?>(Results.Json(new { SalCode = "10001" }, statusCode: status)); }
        await filter(context, Next);
        await filter(context, Next);
        Assert.Equal(cached ? 1 : 2, calls);
        Assert.Equal(cached ? "HIT" : "BYPASS", http.Response.Headers[SharedPublicCache.Header].ToString());
        if (cached) Assert.Equal("10001", JsonDocument.Parse(Assert.Single(store.Values).Value.Json).RootElement.GetProperty("salCode").GetString());
        else Assert.Empty(store.Values);
    }
}
