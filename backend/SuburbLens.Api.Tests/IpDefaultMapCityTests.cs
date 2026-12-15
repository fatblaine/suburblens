using Amazon.Lambda.APIGatewayEvents;
using Amazon.Lambda.AspNetCoreServer;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging.Abstractions;

public class IpDefaultMapCityTests
{
    [Theory]
    [InlineData("AU", "Melbourne", "melbourne")]
    [InlineData("au", "MELBOURNE", "melbourne")]
    [InlineData("AU", "Sydney", "sydney")]
    [InlineData("AU", "Brisbane", "sydney")]
    [InlineData("US", "Melbourne", "sydney")]
    [InlineData("AU", null, "sydney")]
    [InlineData(null, "Melbourne", "sydney")]
    public void OnlyAustralianMelbourneChangesTheDefault(string? country, string? city, string expected)
    {
        Assert.Equal(expected, IpDefaultMapCity.FromLocation(country, city));
    }

    [Fact]
    public void IgnoresForwardedHeadersWithoutAnApiGatewayEvent()
    {
        var http = new DefaultHttpContext();
        http.Request.Headers["X-Forwarded-For"] = "1.1.1.1";
        using var locator = new IpDefaultMapCity(NullLogger<IpDefaultMapCity>.Instance);

        Assert.Equal("sydney", locator.Resolve(http));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("invalid")]
    [InlineData("127.0.0.1")]
    [InlineData("::1")]
    public void FallsBackWhenApiGatewayHasNoUsableSourceAddress(string? sourceIp)
    {
        var http = new DefaultHttpContext();
        http.Items[AbstractAspNetCoreFunction.LAMBDA_REQUEST_OBJECT] = new APIGatewayHttpApiV2ProxyRequest
        {
            RequestContext = new APIGatewayHttpApiV2ProxyRequest.ProxyRequestContext
            {
                Http = new APIGatewayHttpApiV2ProxyRequest.HttpDescription { SourceIp = sourceIp }
            }
        };
        using var locator = new IpDefaultMapCity(NullLogger<IpDefaultMapCity>.Instance);

        Assert.Equal("sydney", locator.Resolve(http));
    }
}
