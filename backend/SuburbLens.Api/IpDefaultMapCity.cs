using System.Net;
using Amazon.Lambda.APIGatewayEvents;
using Amazon.Lambda.AspNetCoreServer;
using MaxMind.GeoIP2;

public sealed class IpDefaultMapCity : IDisposable
{
    private const string Sydney = "sydney";
    private readonly Lazy<DatabaseReader?> _reader;
    private readonly ILogger<IpDefaultMapCity> _logger;

    public IpDefaultMapCity(ILogger<IpDefaultMapCity> logger)
    {
        _logger = logger;
        _reader = new Lazy<DatabaseReader?>(OpenDatabase);
    }

    public string Resolve(HttpContext http)
    {
        if (!http.Items.TryGetValue(AbstractAspNetCoreFunction.LAMBDA_REQUEST_OBJECT, out var request) ||
            request is not APIGatewayHttpApiV2ProxyRequest gatewayRequest ||
            !IPAddress.TryParse(gatewayRequest.RequestContext?.Http?.SourceIp, out var address) ||
            IPAddress.IsLoopback(address))
        {
            return Sydney;
        }

        if (address.IsIPv4MappedToIPv6)
            address = address.MapToIPv4();

        try
        {
            var reader = _reader.Value;
            return reader is not null && reader.TryCity(address, out var result)
                ? FromLocation(result.Country.IsoCode, result.City.Name)
                : Sydney;
        }
        catch (Exception error)
        {
            // City detection is optional. Keep the map usable if the lookup fails.
            _logger.LogWarning("GeoIP city lookup failed ({ErrorType}).", error.GetType().Name);
            return Sydney;
        }
    }

    public static string FromLocation(string? countryCode, string? city) =>
        string.Equals(countryCode, "AU", StringComparison.OrdinalIgnoreCase) &&
        string.Equals(city, "Melbourne", StringComparison.OrdinalIgnoreCase)
            ? "melbourne"
            : Sydney;

    private DatabaseReader? OpenDatabase()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "geoip", "GeoLite2-City.mmdb");

        try
        {
            return new DatabaseReader(path);
        }
        catch (Exception error)
        {
            _logger.LogWarning("GeoIP database could not be opened ({ErrorType}).", error.GetType().Name);
            return null;
        }
    }

    public void Dispose()
    {
        if (_reader.IsValueCreated)
            _reader.Value?.Dispose();
    }
}
