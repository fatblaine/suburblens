using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;

namespace SuburbLens.Api.Tests;

public class AgentMetricContractTests
{
    [Fact]
    public void Published_agent_fields_match_the_api_json_contract()
    {
        var options = new JsonSerializerOptions(SharedPublicCache.JsonOptions);
        options.MakeReadOnly(populateMissingResolver: true);
        using var catalog = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "suburb_metrics.json")));
        var nullability = new NullabilityInfoContext();

        foreach (var metric in catalog.RootElement.EnumerateObject())
        {
            var typeName = metric.Value.GetProperty("response").GetString()!;
            var responseType = typeof(GccsaScope).Assembly.GetType(typeName);
            Assert.True(responseType is not null, $"Missing response type for {metric.Name}: {typeName}");
            foreach (var field in metric.Value.GetProperty("fields").EnumerateObject())
            {
                var label = $"{metric.Name}.{field.Name}";
                var property = ResolveProperty(options, responseType!, field.Name, label);
                var rawType = Nullable.GetUnderlyingType(property.PropertyType);
                var valueType = rawType ?? property.PropertyType;
                var nullable = rawType is not null || (property.AttributeProvider is PropertyInfo member
                    && nullability.Create(member).ReadState == NullabilityState.Nullable);
                var kind = valueType == typeof(string) ? "string"
                    : valueType == typeof(decimal) || valueType == typeof(double) || valueType == typeof(float)
                      || valueType == typeof(int) || valueType == typeof(short) || valueType == typeof(long)
                        ? "number"
                        : valueType.Name;
                var actual = nullable ? $"{kind}?" : kind;
                Assert.True(field.Value.GetString() == actual, $"{label}: expected {field.Value.GetString()}, got {actual}");
            }
        }
    }

    private static JsonPropertyInfo ResolveProperty(JsonSerializerOptions options, Type response, string path, string label)
    {
        var type = response;
        JsonPropertyInfo? property = null;
        foreach (var segment in path.Split('.'))
        {
            var isArray = segment.EndsWith("[]", StringComparison.Ordinal);
            var name = isArray ? segment[..^2] : segment;
            property = options.GetTypeInfo(type).Properties.SingleOrDefault(property => property.Name == name);
            Assert.True(property is not null, $"{label}: missing JSON property '{name}' on {type.Name}");
            type = property!.PropertyType;
            if (isArray)
            {
                Assert.True(type.IsArray, $"{label}: {name} must be an array");
                type = type.GetElementType()!;
            }
        }
        return property!;
    }
}
