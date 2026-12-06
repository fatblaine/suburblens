namespace SuburbLens.Api.Tests;

public class PublicCachePolicyTests
{
    [Fact]
    public void Popular_browser_cache_is_shorter_than_shared_ranking_cache()
        => Assert.Equal("public, max-age=60", PublicCachePolicy.HeaderFor("GET", "/api/suburbs/popular", 200, 3600));

    [Theory]
    [InlineData("/api/suburbs/12345/tenure")]
    [InlineData("/api/suburbs/12345/language")]
    [InlineData("/api/suburbs/12345/education")]
    [InlineData("/api/suburbs/12345/housing-mix")]
    [InlineData("/api/suburbs/12345/density")]
    [InlineData("/api/suburbs/12345/amenities")]
    [InlineData("/api/suburbs/12345/distances")]
    [InlineData("/api/suburbs/12345/nearby")]
    [InlineData("/api/suburbs/tenure/batch")]
    [InlineData("/api/suburbs/heatmap")]
    public void Public_success_is_cacheable(string path)
        => Assert.Equal("public, max-age=3600", PublicCachePolicy.HeaderFor("GET", path, 200, 3600));

    [Theory]
    [InlineData(400)]
    [InlineData(401)]
    [InlineData(403)]
    [InlineData(404)]
    [InlineData(429)]
    [InlineData(500)]
    public void Errors_are_never_cached(int status)
        => Assert.Equal("no-store", PublicCachePolicy.HeaderFor("GET", "/api/suburbs/heatmap", status, 3600));

    [Theory]
    [InlineData("GET", "/api/suburbs/search")]
    [InlineData("GET", "/api/suburbs/search/batch")]
    [InlineData("GET", "/api/suburbs/12345/crime")]
    [InlineData("POST", "/api/suburbs/12345/tenure")]
    [InlineData("GET", "/chat")]
    [InlineData("GET", "/health")]
    public void Other_routes_keep_their_own_policy(string method, string path)
        => Assert.Null(PublicCachePolicy.HeaderFor(method, path, 200, 3600));

    [Fact]
    public void Redis_keys_isolate_environments_and_revisions()
    {
        var prod = HeatmapScope.Resolve("sydney", "prod", "r1").CacheKey;
        Assert.NotEqual(prod, HeatmapScope.Resolve("sydney", "dev", "r1").CacheKey);
        Assert.NotEqual(prod, HeatmapScope.Resolve("sydney", "prod", "r2").CacheKey);
    }
}
