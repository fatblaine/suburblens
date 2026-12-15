using Amazon.SimpleSystemsManagement;
using Amazon.SimpleSystemsManagement.Model;
using Dapper;
using Npgsql;
using System.Data;
using System.Text.Json;
using StackExchange.Redis;

var builder = WebApplication.CreateBuilder(args);

// camelCase JSON responses
builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.PropertyNamingPolicy = JsonNamingPolicy.CamelCase);

// RFC-7807 problem+json for unhandled errors (see app.UseExceptionHandler below)
builder.Services.AddProblemDetails();

// Lambda hosting
builder.Services.AddAWSLambdaHosting(LambdaEventSource.HttpApi);
builder.Services.AddSingleton<IpDefaultMapCity>();

// Connection string resolution (once at startup; baked into SnapStart snapshot):
//  1. Local dev: SUPABASE_DB_URL from appsettings.Development.json / env var.
//  2. Cloud: fetched & decrypted from an SSM SecureString parameter — the secret
//     never lives in git, the CloudFormation template, or the Lambda env vars.
var connStr = builder.Configuration["SUPABASE_DB_URL"];
if (string.IsNullOrWhiteSpace(connStr))
{
    var paramName = builder.Configuration["DB_URL_SSM_PARAM"] ?? "/suburblens/supabase-db-url";
    using var ssm = new AmazonSimpleSystemsManagementClient();
    var resp = await ssm.GetParameterAsync(new GetParameterRequest
    {
        Name = paramName,
        WithDecryption = true
    });
    connStr = resp.Parameter.Value;
}
if (string.IsNullOrWhiteSpace(connStr))
    throw new InvalidOperationException("Database connection string could not be resolved (SUPABASE_DB_URL / DB_URL_SSM_PARAM).");

// SSL Mode=VerifyFull checks the server against Supabase's root CA (shipped in
// certs/). A relative Root Certificate path is resolved against the app directory,
// not the working directory, so the same connection string works locally and on Lambda.
var csb = new NpgsqlConnectionStringBuilder(connStr);
if (!string.IsNullOrEmpty(csb.RootCertificate) && !Path.IsPathRooted(csb.RootCertificate))
{
    csb.RootCertificate = Path.Combine(AppContext.BaseDirectory, csb.RootCertificate);
    connStr = csb.ConnectionString;
}

// Npgsql — connection left closed; Dapper opens/closes per query
builder.Services.AddScoped<IDbConnection>(_ => new NpgsqlConnection(connStr));

// Redis cache (optional). Local dev: REDIS_CONNECTION=localhost:6379.
// Cloud: the connection string (incl. Upstash password) is fetched & decrypted
// from an SSM SecureString — same pattern as the DB URL, no plaintext in git.
var redisConn = builder.Configuration["REDIS_CONNECTION"];
if (string.IsNullOrWhiteSpace(redisConn))
{
    var redisParam = builder.Configuration["REDIS_SSM_PARAM"];
    if (!string.IsNullOrWhiteSpace(redisParam))
    {
        using var ssm = new AmazonSimpleSystemsManagementClient();
        var resp = await ssm.GetParameterAsync(new GetParameterRequest
        {
            Name = redisParam,
            WithDecryption = true
        });
        redisConn = resp.Parameter.Value;
    }
}

// Lazy so the TCP connection is opened on first request (post-SnapStart restore),
// not baked into the snapshot where the socket would already be dead.
// AbortOnConnectFail=false → Redis being down never crashes startup or a request.
Lazy<Task<ConnectionMultiplexer>>? redisLazy = null;
if (!string.IsNullOrWhiteSpace(redisConn))
{
    var redisOptions = ConfigurationOptions.Parse(redisConn);
    redisOptions.AbortOnConnectFail = false;
    redisOptions.ConnectTimeout = 2000;
    redisOptions.ConnectRetry = 1;
    redisOptions.BacklogPolicy = BacklogPolicy.FailFast;
    redisLazy = new Lazy<Task<ConnectionMultiplexer>>(() => ConnectionMultiplexer.ConnectAsync(redisOptions));
}

var heatmapTtl = TimeSpan.FromSeconds(
    builder.Configuration.GetValue("HEATMAP_CACHE_TTL_SECONDS", 86400));
var publicBrowserTtl = Math.Clamp(builder.Configuration.GetValue("PUBLIC_BROWSER_CACHE_TTL_SECONDS", 3600), 0, 86400);
var dataRevision = builder.Configuration["PUBLIC_DATA_REVISION"] ?? PublicCachePolicy.DefaultRevision;
var cacheEnvironment = builder.Configuration["CACHE_ENVIRONMENT"] ?? builder.Environment.EnvironmentName;
var popularTtl = TimeSpan.FromSeconds(Math.Clamp(builder.Configuration.GetValue("POPULAR_CACHE_TTL_SECONDS", 1800), 60, 86400));
var profileTtl = TimeSpan.FromSeconds(Math.Clamp(builder.Configuration.GetValue("PROFILE_CACHE_TTL_SECONDS", 86400), 60, 604800));
builder.Services.AddSingleton<IPublicCacheStore>(new RedisPublicCacheStore(async () =>
    redisLazy is null ? null : (await redisLazy.Value).GetDatabase()));
builder.Services.AddSingleton(sp => new SharedPublicCache(sp.GetRequiredService<IPublicCacheStore>(),
    cacheEnvironment, dataRevision, sp.GetRequiredService<ILogger<SharedPublicCache>>()));

// CORS
builder.Services.AddCors(options =>
{
    options.AddDefaultPolicy(p => p
        .WithOrigins(
            "http://localhost:5173",
            // Production domain. www is canonical; the apex 301s to it in Amplify,
            // but both are listed so a direct apex call is never blocked.
            "https://www.suburblensapp.com",
            "https://suburblensapp.com",
            // Amplify default domains — kept alive during the cutover, safe to
            // drop once the custom domain has been stable for a couple of weeks.
            "https://main.d1yrvhzuhaioqy.amplifyapp.com",
            "https://dev.d1yrvhzuhaioqy.amplifyapp.com"
        )
        .AllowAnyMethod()
        .AllowAnyHeader()
        .WithExposedHeaders(SharedPublicCache.Header));
});

// Development-only API documentation.
builder.Services.AddEndpointsApiExplorer();
builder.Services.AddSwaggerGen(c =>
{
    c.SwaggerDoc("v1", new() { Title = "SuburbLens API", Version = "v1" });
});

var app = builder.Build();
var publicCache = app.Services.GetRequiredService<SharedPublicCache>();
app.UseCors();
app.Use(async (http, next) =>
{
    http.Response.OnStarting(() =>
    {
        var header = PublicCachePolicy.HeaderFor(http.Request.Method, http.Request.Path.Value ?? "", http.Response.StatusCode, publicBrowserTtl);
        if (header is not null) http.Response.Headers.CacheControl = header;
        return Task.CompletedTask;
    });
    await next(http);
});

// Any unhandled exception (e.g. a DB outage) → application/problem+json 500
// instead of a raw stack trace. Explicit Results.NotFound/BadRequest are unaffected.
app.UseExceptionHandler();
app.UseStatusCodePages();

if (app.Environment.IsDevelopment())
{
    app.UseSwagger();
    app.UseSwaggerUI();
}

// === API Endpoints ===

// Upper bound on batch-endpoint array inputs, so a caller can't push thousands
// of values into a single `= ANY(...)` query.
const int MaxBatch = 50;

app.MapGet("/health", () => Results.Ok(new { status = "ok" }));

app.MapGet("/api/map/default-city", (HttpContext http, IpDefaultMapCity locator) =>
{
    http.Response.Headers.CacheControl = "no-store";
    return Results.Ok(new { city = locator.Resolve(http) });
});

app.MapGet("/api/suburbs/popular", async (IDbConnection db) =>
{
    var rows = await db.QueryAsync<PopularSuburb>(@"
        SELECT p.sal_code AS SalCode, p.sal_name AS SalName,
               p.state_name AS StateName, p.gccsa_name AS GccsaName,
               p.view_count::bigint AS ViewCount
        FROM v_popular_suburbs p
        JOIN geo_sal s ON s.sal_code = p.sal_code
        WHERE s.gccsa_code = ANY(@gccsa)
        ORDER BY p.view_count DESC, p.sal_code
        LIMIT 8", new { gccsa = GccsaScope.All });
    return Results.Ok(rows.ToArray());
}).AddEndpointFilter(publicCache.Filter("popular", popularTtl,
    _ => $"sydney-melbourne:8:{DateTime.UtcNow:yyyy-MM}"));

// Fuzzy search suburbs by name (for autocomplete) - only Sydney/Melbourne for now
app.MapGet("/api/suburbs/search", async (IDbConnection db, string q) =>
{
    if (string.IsNullOrWhiteSpace(q) || q.Length < 2)
        return Results.BadRequest(new { error = "Query must be at least 2 characters" });

    var results = await db.QueryAsync<SuburbSearchResult>(@"
        SELECT sal_code AS SalCode, sal_name AS SalName,
               state_name AS StateName, gccsa_name AS GccsaName
        FROM geo_sal
        WHERE gccsa_code = ANY(@gccsa)
          AND (sal_name ILIKE @contains                -- correct spelling: substring match
               OR similarity(sal_name, @q) >= 0.25)    -- typo tolerance: trigram similarity (pg_trgm)
        ORDER BY
            CASE
                WHEN sal_name ILIKE @exact    THEN 0   -- exact name match
                WHEN sal_name ILIKE @prefix   THEN 1   -- starts with the query
                WHEN sal_name ILIKE @word     THEN 2   -- a later word starts with the query
                WHEN sal_name ILIKE @contains THEN 3   -- contains the query somewhere
                ELSE 4                                 -- fuzzy-only match (typo)
            END,
            similarity(sal_name, @q) DESC,  -- within a tier, closest spelling ranks first
            length(sal_name),               -- then shorter names rank as closer matches
            sal_name                        -- alphabetical tie-breaker
        LIMIT 10",
        new
        {
            q,
            exact = q,
            prefix = $"{q}%",
            word = $"% {q}%",
            contains = $"%{q}%",
            gccsa = GccsaScope.All,
        });

    return Results.Ok(results);
});

// Batch fuzzy search by suburb name
app.MapGet("/api/suburbs/search/batch", async (IDbConnection db, string[] names) =>
{
    if (names == null || names.Length == 0)
        return Results.BadRequest(new { error = "Names query parameter is required" });

    if (names.Length > MaxBatch)
        return Results.BadRequest(new { error = $"Too many names (max {MaxBatch})" });

    var patterns = names
        .Where(n => !string.IsNullOrWhiteSpace(n) && n.Trim().Length >= 2)
        .Select(n => $"%{n.Trim()}%")
        .ToArray();

    if (patterns.Length == 0)
        return Results.BadRequest(new { error = "Each name must be at least 2 characters" });

    var results = await db.QueryAsync<SuburbSearchResult>(@"
        SELECT sal_code AS SalCode, sal_name AS SalName,
               state_name AS StateName, gccsa_name AS GccsaName
        FROM geo_sal
        WHERE sal_name ILIKE ANY(@patterns)
          AND gccsa_code = ANY(@gccsa)
        ORDER BY sal_name",
        new { patterns, gccsa = GccsaScope.All });

    return Results.Ok(results);
});

// Get tenure data for a suburb by SAL code
app.MapGet("/api/suburbs/{salCode}/tenure", async (IDbConnection db, string salCode) =>
{
    var row = await db.QuerySingleOrDefaultAsync<TenureRow>(
        TenureQuery.SelectPrefix + "sal_code = @salCode",
        new { salCode });

    if (row is null)
        return Results.NotFound(new { error = $"Suburb not found: {salCode}" });

    return Results.Ok(TenureQuery.Map(row));
}).AddEndpointFilter(publicCache.Filter("tenure", profileTtl));

// Batch tenure lookup by SAL code
app.MapGet("/api/suburbs/tenure/batch", async (IDbConnection db, HttpContext http, string[] salCodes) =>
{
    if (salCodes == null || salCodes.Length == 0)
        return Results.BadRequest(new { error = "salCodes query parameter is required" });

    if (salCodes.Length > MaxBatch)
        return Results.BadRequest(new { error = $"Too many salCodes (max {MaxBatch})" });

    if (salCodes.Any(code => code.Length != 5 || code.Any(c => c is < '0' or > '9')))
        return Results.BadRequest(new { error = "Each salCode must contain five digits" });

    var values = await publicCache.GetManyOrCreateAsync("tenure", salCodes, profileTtl, async missing =>
    {
        var rows = await db.QueryAsync<TenureRow>(
            TenureQuery.SelectPrefix + "sal_code = ANY(@salCodes)", new { salCodes = missing });
        return rows.Select(TenureQuery.Map).ToDictionary(row => row.SalCode,
            row => JsonSerializer.Serialize(row, SharedPublicCache.JsonOptions));
    });
    http.Response.Headers[SharedPublicCache.Header] = SharedPublicCache.CombinedStatus(values.Values.Select(value => value.Status));
    var json = "[" + string.Join(",", values.Values.Where(value => value.Json is not null).Select(value => value.Json)) + "]";
    return Results.Content(json, "application/json");
});

// Find nearby suburbs of the designated suburb
app.MapGet("/api/suburbs/{salCode}/nearby", async (IDbConnection db, string salCode, int limit = 5) =>
{
    if (limit < 1 || limit > 10) limit = 5;

    var target = await db.QuerySingleOrDefaultAsync<SuburbSearchResult>(@"
        SELECT sal_code AS SalCode, sal_name AS SalName,
               state_name AS StateName, gccsa_name AS GccsaName
        FROM geo_sal
        WHERE sal_code = @salCode",
        new { salCode });

    if (target is null)
        return Results.NotFound(new { error = $"Suburb not found: {salCode}" });

    // Keep centroid geometry in SQL to avoid lossy text conversions.
    var nearby = await db.QueryAsync<NearbySuburbResult>(@"
        SELECT
            g.sal_code   AS SalCode,
            g.sal_name   AS SalName,
            g.state_name AS StateName,
            g.gccsa_name AS GccsaName,
            ROUND(ST_Distance(
                g.centroid,
                ref.centroid
            )::numeric, 0)::int AS DistanceMeters
        FROM geo_sal g
        CROSS JOIN (
            SELECT centroid FROM geo_sal WHERE sal_code = @salCode
        ) ref
        WHERE
            g.sal_code != @salCode
            AND g.gccsa_code = ANY(@gccsa)
            AND g.centroid IS NOT NULL
            AND ST_DWithin(g.centroid, ref.centroid, 20000)
        ORDER BY DistanceMeters ASC
        LIMIT @limit",
        new { salCode, limit, gccsa = GccsaScope.All });

    return Results.Ok(new
    {
        suburb = new { target.SalCode, target.SalName },
        nearby = nearby
    });
});

// Straight-line distances from a suburb centroid to key POIs (same city only)
app.MapGet("/api/suburbs/{salCode}/distances", async (IDbConnection db, string salCode) =>
{
    var rows = await db.QueryAsync<PoiDistanceResult>(@"
        SELECT
            p.code                                              AS Code,
            p.name                                              AS Name,
            p.short_name                                        AS ShortName,
            p.category                                          AS Category,
            ROUND(ST_Distance(p.geom, ref.centroid)::numeric, 0)::int AS DistanceMeters
        FROM poi p
        CROSS JOIN (
            SELECT centroid, gccsa_code
            FROM geo_sal
            WHERE sal_code = @salCode
        ) ref
        WHERE p.gccsa_code = ref.gccsa_code
          AND ref.centroid IS NOT NULL
        ORDER BY
            CASE p.category WHEN 'cbd' THEN 0 ELSE 1 END,
            DistanceMeters ASC",
        new { salCode });

    var list = rows.ToArray();
    if (list.Length == 0)
        return Results.NotFound(new { error = $"Suburb not found or out of scope: {salCode}" });

    return Results.Ok(new PoiDistancesResponse(salCode, list));
}).AddEndpointFilter(publicCache.Filter("distances", profileTtl));

// Get language data for a suburb by SAL code
app.MapGet("/api/suburbs/{salCode}/language", async (IDbConnection db, string salCode) =>
{
    var rows = await db.QueryAsync<LanguageRow>(@"
          SELECT
              sal_code AS SalCode, sal_name AS SalName,
              state_name AS StateName, gccsa_name AS GccsaName,
              sa2_code AS Sa2Code, sa2_name AS Sa2Name,
              census_year AS CensusYear, total_persons AS TotalPersons,
              english_only_pct AS EnglishOnlyPct, arabic_pct AS ArabicPct,
              aus_indigenous_pct AS AusIndigenousPct, bengali_pct AS BengaliPct,
              cantonese_pct AS CantonesePct, mandarin_pct AS MandarinPct,
              chinese_other_pct AS ChineseOtherPct, chinese_total_pct AS ChineseTotalPct,
              croatian_pct AS CroatianPct, filipino_pct AS FilipinosPct,
              french_pct AS FrenchPct, german_pct AS GermanPct,
              greek_pct AS GreekPct, gujarati_pct AS GujaratiPct,
              hindi_pct AS HindiPct, indonesian_pct AS IndonesianPct,
              italian_pct AS ItalianPct, japanese_pct AS JapanesePct,
              korean_pct AS KoreanPct, macedonian_pct AS MacedonianPct,
              malayalam_pct AS MalayalamPct, nepali_pct AS NepaliPct,
              persian_dari_pct AS PersianDariPct, portuguese_pct AS PortuguesePct,
              punjabi_pct AS PunjabiPct, russian_pct AS RussianPct,
              serbian_pct AS SerbianPct, sinhalese_pct AS SinhalesePct,
              spanish_pct AS SpanishPct, tagalog_pct AS TagalogPct,
              tamil_pct AS TamilPct, thai_pct AS ThaiPct,
              turkish_pct AS TurkishPct, urdu_pct AS UrduPct,
              vietnamese_pct AS VietnamesePct, other_language_pct AS OtherLanguagePct
          FROM v_language_profile
          WHERE sal_code = @salCode
          ORDER BY census_year",
          new { salCode });

    var rowList = rows.ToList();
    if (rowList.Count == 0)
        return Results.NotFound(new { error = $"Suburb not found: {salCode}" });

    var first = rowList[0];
    var byYear = rowList.ToDictionary(r => r.CensusYear);

    static LanguageYearData? ToYearData(Dictionary<short, LanguageRow> d, short year)
    {
        if (!d.TryGetValue(year, out var r)) return null;
        var languages = new[]
        {
            new LanguageEntry("English only",    r.EnglishOnlyPct),
            new LanguageEntry("Mandarin",         r.MandarinPct),
            new LanguageEntry("Cantonese",        r.CantonesePct),
            new LanguageEntry("Arabic",           r.ArabicPct),
            new LanguageEntry("Vietnamese",       r.VietnamesePct),
            new LanguageEntry("Hindi",            r.HindiPct),
            new LanguageEntry("Punjabi",          r.PunjabiPct),
            new LanguageEntry("Spanish",          r.SpanishPct),
            new LanguageEntry("Italian",          r.ItalianPct),
            new LanguageEntry("Greek",            r.GreekPct),
            new LanguageEntry("Tagalog",          r.TagalogPct),
            new LanguageEntry("Korean",           r.KoreanPct),
            new LanguageEntry("Tamil",            r.TamilPct),
            new LanguageEntry("Bengali",          r.BengaliPct),
            new LanguageEntry("Gujarati",         r.GujaratiPct),
            new LanguageEntry("Indonesian",       r.IndonesianPct),
            new LanguageEntry("Nepali",           r.NepaliPct),
            new LanguageEntry("French",           r.FrenchPct),
            new LanguageEntry("Urdu",             r.UrduPct),
            new LanguageEntry("Persian/Dari",     r.PersianDariPct),
            new LanguageEntry("Japanese",         r.JapanesePct),
            new LanguageEntry("Malayalam",        r.MalayalamPct),
            new LanguageEntry("Portuguese",       r.PortuguesePct),
            new LanguageEntry("Russian",          r.RussianPct),
            new LanguageEntry("Turkish",          r.TurkishPct),
            new LanguageEntry("Serbian",          r.SerbianPct),
            new LanguageEntry("German",           r.GermanPct),
            new LanguageEntry("Filipino",         r.FilipinosPct),
            new LanguageEntry("Croatian",         r.CroatianPct),
            new LanguageEntry("Macedonian",       r.MacedonianPct),
            new LanguageEntry("Sinhalese",        r.SinhalesePct),
            new LanguageEntry("Thai",             r.ThaiPct),
            new LanguageEntry("Aus. Indigenous",  r.AusIndigenousPct),
            new LanguageEntry("Chinese (other)",  r.ChineseOtherPct),
            new LanguageEntry("Other",            r.OtherLanguagePct),
        }
        .Where(e => e.Pct > 0)
        .OrderByDescending(e => e.Pct)
        .ToArray();
        return new LanguageYearData(r.TotalPersons, languages);
    }

    return Results.Ok(new LanguageResponse(
        SalCode: first.SalCode,
        SalName: first.SalName,
        StateName: first.StateName,
        GccsaName: first.GccsaName,
        Sa2Code: first.Sa2Code,
        Sa2Name: first.Sa2Name,
        Y2011: ToYearData(byYear, 2011),
        Y2016: ToYearData(byYear, 2016),
        Y2021: ToYearData(byYear, 2021),
        DataNote: $"Language data is based on the ABS SA2 '{first.Sa2Name}', which may include nearby suburbs."
    ));
}).AddEndpointFilter(publicCache.Filter("language", profileTtl));

app.MapGet("/api/suburbs/{salCode}/birthcountry", async (IDbConnection db, string salCode) =>
  {
      var rows = await db.QueryAsync<BirthCountryRow>(@"
          SELECT
              sal_code AS SalCode, sal_name AS SalName,
              state_name AS StateName, gccsa_name AS GccsaName,
              sa2_code AS Sa2Code, sa2_name AS Sa2Name,
              census_year AS CensusYear, total_persons AS TotalPersons,
              australia_pct AS AustraliaPct, china_pct AS ChinaPct,
              india_pct AS IndiaPct, new_zealand_pct AS NewZealandPct,
              philippines_pct AS PhilippinesPct, vietnam_pct AS VietnamPct,
              uk_pct AS UkPct, south_africa_pct AS SouthAfricaPct,
              malaysia_pct AS MalaysiaPct, south_korea_pct AS SouthKoreaPct,
              italy_pct AS ItalyPct, sri_lanka_pct AS SriLankaPct,
              nepal_pct AS NepalPct, pakistan_pct AS PakistanPct,
              hong_kong_pct AS HongKongPct, usa_pct AS UsaPct,
              lebanon_pct AS LebanonPct, iraq_pct AS IraqPct,
              germany_pct AS GermanyPct, indonesia_pct AS IndonesiaPct,
              bangladesh_pct AS BangladeshPct, afghanistan_pct AS AfghanistanPct,
              greece_pct AS GreecePct, egypt_pct AS EgyptPct,
              fiji_pct AS FijiPct, croatia_pct AS CroatiaPct,
              ireland_pct AS IrelandPct, japan_pct AS JapanPct,
              netherlands_pct AS NetherlandsPct, poland_pct AS PolandPct,
              singapore_pct AS SingaporePct, taiwan_pct AS TaiwanPct,
              thailand_pct AS ThailandPct, canada_pct AS CanadaPct,
              born_elsewhere_pct AS BornElsewherePct
          FROM v_birthcountry_profile
          WHERE sal_code = @salCode
          ORDER BY census_year",
          new { salCode });

      var rowList = rows.ToList();
      if (rowList.Count == 0)
          return Results.NotFound(new { error = $"Suburb not found: {salCode}" });

      var first = rowList[0];
      var byYear = rowList.ToDictionary(r => r.CensusYear);

      static BirthCountryYearData? ToYearData(Dictionary<short, BirthCountryRow> d, short year)
      {
          if (!d.TryGetValue(year, out var r)) return null;
          var entries = new[]
          {
              new CountryEntry("Australia",    r.AustraliaPct),
              new CountryEntry("China",        r.ChinaPct),
              new CountryEntry("India",        r.IndiaPct),
              new CountryEntry("New Zealand",  r.NewZealandPct),
              new CountryEntry("Philippines",  r.PhilippinesPct),
              new CountryEntry("Vietnam",      r.VietnamPct),
              new CountryEntry("UK",           r.UkPct),
              new CountryEntry("South Africa", r.SouthAfricaPct),
              new CountryEntry("Malaysia",     r.MalaysiaPct),
              new CountryEntry("South Korea",  r.SouthKoreaPct),
              new CountryEntry("Italy",        r.ItalyPct),
              new CountryEntry("Sri Lanka",    r.SriLankaPct),
              new CountryEntry("Nepal",        r.NepalPct),
              new CountryEntry("Pakistan",     r.PakistanPct),
              new CountryEntry("Hong Kong",    r.HongKongPct),
              new CountryEntry("USA",          r.UsaPct),
              new CountryEntry("Lebanon",      r.LebanonPct),
              new CountryEntry("Iraq",         r.IraqPct),
              new CountryEntry("Germany",      r.GermanyPct),
              new CountryEntry("Indonesia",    r.IndonesiaPct),
              new CountryEntry("Bangladesh",   r.BangladeshPct),
              new CountryEntry("Afghanistan",  r.AfghanistanPct),
              new CountryEntry("Greece",       r.GreecePct),
              new CountryEntry("Egypt",        r.EgyptPct),
              new CountryEntry("Fiji",         r.FijiPct),
              new CountryEntry("Croatia",      r.CroatiaPct),
              new CountryEntry("Ireland",      r.IrelandPct),
              new CountryEntry("Japan",        r.JapanPct),
              new CountryEntry("Netherlands",  r.NetherlandsPct),
              new CountryEntry("Poland",       r.PolandPct),
              new CountryEntry("Singapore",    r.SingaporePct),
              new CountryEntry("Taiwan",       r.TaiwanPct),
              new CountryEntry("Thailand",     r.ThailandPct),
              new CountryEntry("Canada",       r.CanadaPct),
              new CountryEntry("Other",        r.BornElsewherePct),
          }
          .Where(e => e.Pct > 0)
          .OrderByDescending(e => e.Pct)
          .ToArray();
          return new BirthCountryYearData(r.TotalPersons, entries);
      }

      return Results.Ok(new BirthCountryResponse(
          SalCode: first.SalCode,
          SalName: first.SalName,
          StateName: first.StateName,
          GccsaName: first.GccsaName,
          Sa2Code: first.Sa2Code,
          Sa2Name: first.Sa2Name,
          Y2011: ToYearData(byYear, 2011),
          Y2016: ToYearData(byYear, 2016),
          Y2021: ToYearData(byYear, 2021),
          DataNote: $"Birth country data is based on the ABS SA2 '{first.Sa2Name}', which may include nearby suburbs."
      ));
  });

app.MapGet("/api/suburbs/{salCode}/education", async (IDbConnection db, string salCode) =>
{
    var rows = await db.QueryAsync<EducationRow>(@"
        SELECT
            sal_code AS SalCode, sal_name AS SalName,
            state_name AS StateName, gccsa_name AS GccsaName,
            sa2_code AS Sa2Code, sa2_name AS Sa2Name,
            census_year AS CensusYear, total_persons AS TotalPersons,
            postgrad_deg_pct  AS PostgradDegPct,
            grad_dip_cert_pct AS GradDipCertPct,
            bach_deg_pct      AS BachDegPct,
            adv_dip_dip_pct   AS AdvDipDipPct,
            cert_iii_iv_pct   AS CertIIIIVPct,
            cert_i_ii_pct     AS CertIIIPct,
            university_pct    AS UniversityPct
        FROM v_education_profile
        WHERE sal_code = @salCode
        ORDER BY census_year",
        new { salCode });

    var rowList = rows.ToList();
    if (rowList.Count == 0)
        return Results.NotFound(new { error = $"Suburb not found: {salCode}" });

    var first = rowList[0];
    var byYear = rowList.ToDictionary(r => r.CensusYear);

    static EducationYearData? ToYearData(Dictionary<short, EducationRow> d, short year)
    {
        if (!d.TryGetValue(year, out var r)) return null;
        var levels = new[]
        {
            new EducationLevel("Postgraduate",          r.PostgradDegPct),
            new EducationLevel("Grad Diploma/Cert",     r.GradDipCertPct),
            new EducationLevel("Bachelor Degree",       r.BachDegPct),
            new EducationLevel("Adv Diploma/Diploma",   r.AdvDipDipPct),
            new EducationLevel("Certificate III/IV",    r.CertIIIIVPct),
            new EducationLevel("Certificate I/II",      r.CertIIIPct),
        };
        return new EducationYearData(r.TotalPersons, r.UniversityPct, levels);
    }

    // benchmark — this suburb's university_pct vs same-city suburbs, latest census year.
    // university_pct is already per-person, so no "by count" caveat here (unlike crime).
    var eduBench = await db.QueryFirstOrDefaultAsync<EducationBenchmarkRow>(@"
        SELECT university_pct::float8 AS UniversityPct,
               pct_rank::float8       AS PctRank,
               median_pct::float8     AS MedianPct,
               cohort_max::float8     AS CohortMax,
               cohort_count::int      AS CohortCount,
               gccsa_name             AS GccsaName
        FROM v_education_benchmark
        WHERE sal_code = @salCode
          AND census_year = (SELECT MAX(census_year)
                             FROM v_education_benchmark WHERE sal_code = @salCode)",
        new { salCode });

    var eduBenchmark = eduBench is null ? null : new EducationBenchmark(
        UniversityPct: eduBench.UniversityPct,
        PercentileRank: eduBench.PctRank,
        MedianPct: eduBench.MedianPct,
        CohortMax: eduBench.CohortMax,
        CohortCount: eduBench.CohortCount,
        CohortName: eduBench.GccsaName);

    return Results.Ok(new EducationResponse(
        SalCode: first.SalCode,
        SalName: first.SalName,
        StateName: first.StateName,
        GccsaName: first.GccsaName,
        Sa2Code: first.Sa2Code,
        Sa2Name: first.Sa2Name,
        Y2011: ToYearData(byYear, 2011),
        Y2016: ToYearData(byYear, 2016),
        Y2021: ToYearData(byYear, 2021),
        Benchmark: eduBenchmark,
        DataNote: $"Education data is based on the ABS SA2 '{first.Sa2Name}', which may include nearby suburbs."
    ));
}).AddEndpointFilter(publicCache.Filter("education", profileTtl));

// housing mix — 2021 ABS GCP G36 at the user-facing SAL level. Unlike the
// cross-year profiles above, this is a suburb-level snapshot and needs no SA2 bridge.
app.MapGet("/api/suburbs/{salCode}/housing-mix", async (
    IDbConnection db, string salCode) =>
{
    var row = await db.QueryFirstOrDefaultAsync<HousingMixRow>(@"
        SELECT
            sal_code AS SalCode, sal_name AS SalName,
            state_name AS StateName, gccsa_name AS GccsaName,
            census_year AS CensusYear,
            separate_houses AS SeparateHouses,
            semi_detached_townhouses AS SemiDetachedTownhouses,
            apartments AS Apartments,
            other_dwellings AS OtherDwellings,
            structure_not_stated AS StructureNotStated,
            total_occupied_private_dwellings AS TotalOccupiedPrivateDwellings,
            apartments_per_100_houses::float8 AS ApartmentsPer100Houses,
            apartment_share_pct::float8 AS ApartmentSharePct,
            townhouse_share_pct::float8 AS TownhouseSharePct,
            city_median_apartments_per_100_houses::float8
                AS CityMedianApartmentsPer100Houses,
            attached_dwellings AS AttachedDwellings,
            attached_dwellings_per_100_houses::float8
                AS AttachedDwellingsPer100Houses,
            city_median_attached_dwellings_per_100_houses::float8
                AS CityMedianAttachedDwellingsPer100Houses
        FROM v_housing_mix
        WHERE sal_code = @salCode",
        new { salCode });

    if (row is null)
        return Results.NotFound(new { error = $"Housing mix data not available for: {salCode}" });

    return Results.Ok(new HousingMixResponse(
        SalCode: row.SalCode,
        SalName: row.SalName,
        StateName: row.StateName,
        GccsaName: row.GccsaName,
        CensusYear: row.CensusYear,
        Housing: new HousingMixData(
            SeparateHouses: row.SeparateHouses,
            SemiDetachedTownhouses: row.SemiDetachedTownhouses,
            Apartments: row.Apartments,
            OtherDwellings: row.OtherDwellings,
            StructureNotStated: row.StructureNotStated,
            TotalOccupiedPrivateDwellings: row.TotalOccupiedPrivateDwellings,
            ApartmentsPer100Houses: row.ApartmentsPer100Houses,
            ApartmentSharePct: row.ApartmentSharePct,
            TownhouseSharePct: row.TownhouseSharePct,
            CityMedianApartmentsPer100Houses: row.CityMedianApartmentsPer100Houses,
            AttachedDwellings: row.AttachedDwellings,
            AttachedDwellingsPer100Houses: row.AttachedDwellingsPer100Houses,
            CityMedianAttachedDwellingsPer100Houses: row.CityMedianAttachedDwellingsPer100Houses),
        DataNote: "2021 ABS Census General Community Profile, SAL-level occupied " +
                  "private dwellings. Attached dwellings include apartments, semi-detached " +
                  "homes, terraces and townhouses. Housing mix is a snapshot, not an " +
                  "investment recommendation."
    ));
});

// crime — recorded criminal incidents, Greater Sydney (NSW BOCSAR) and Greater Melbourne
// (VIC CSA), year ending June. The view filters to 1GSYD/2GMEL and each city's last 5
// year-endings, so an out-of-scope salCode returns 0 rows → 404 (the card doesn't render).
app.MapGet("/api/suburbs/{salCode}/crime", async (IDbConnection db, string salCode) =>
{
    var rows = await db.QueryAsync<CrimeRow>(@"
        SELECT sal_code AS SalCode, sal_name AS SalName,
               state_name AS StateName, gccsa_name AS GccsaName,
               year_ending AS YearEnding,
               offence_category AS OffenceCategory, incidents AS Incidents
        FROM v_crime_profile
        WHERE sal_code = @salCode
        ORDER BY year_ending, offence_category",
        new { salCode });

    var rowList = rows.ToList();
    if (rowList.Count == 0)
        return Results.NotFound(new { error = $"Crime data not available for: {salCode}" });

    var first = rowList[0];

    // reshape the flat rows into { yearEnding, total, categories[] } per year
    var periods = rowList
        .GroupBy(r => r.YearEnding)
        .OrderBy(g => g.Key)
        .Select(g => new CrimePeriod(
            YearEnding: g.Key,
            Total: g.Sum(r => r.Incidents),
            Categories: g.Select(r => new CrimeCategory(r.OffenceCategory, r.Incidents))
                         .OrderByDescending(c => c.Incidents).ToArray()))
        .ToArray();

    // benchmark — this suburb's latest-year total vs all suburbs in its own city
    // (the two states record offences differently, so there is no cross-city rank).
    // percentile_cont can't be a window fn, so median comes from v_crime_benchmark.
    var bench = await db.QueryFirstOrDefaultAsync<CrimeBenchmarkRow>(@"
        SELECT total_incidents::int  AS TotalIncidents,
               pct_rank::float8      AS PctRank,
               median_total::float8  AS MedianTotal,
               cohort_max::int       AS CohortMax,
               cohort_count::int     AS CohortCount
        FROM v_crime_benchmark
        WHERE sal_code = @salCode
          AND year_ending = (SELECT MAX(year_ending)
                             FROM v_crime_benchmark WHERE sal_code = @salCode)",
        new { salCode });

    var benchmark = bench is null ? null : new CrimeBenchmark(
        Total: bench.TotalIncidents,
        PercentileRank: bench.PctRank,
        MedianTotal: bench.MedianTotal,
        CohortMax: bench.CohortMax,
        CohortCount: bench.CohortCount);

    CrimeResidentRate? residentRate = null;
    CrimeResidentRateBenchmark? residentRateBenchmark = null;
    try
    {
        residentRate = await db.QuerySingleOrDefaultAsync<CrimeResidentRate>(@"
            SELECT r.year_ending AS YearEnding,
                   r.incidents_per_100k AS IncidentsPer100k,
                   r.estimated_residents AS ResidentPopulation,
                   to_char(r.population_date, 'YYYY-MM-DD') AS PopulationDate,
                   CASE WHEN b.source_url IS NOT NULL THEN 'ABS SA1 estimates via QGSO' END AS PopulationSource,
                   b.source_url AS PopulationSourceUrl,
                   r.source_version AS PopulationSourceVersion,
                   r.rate_status AS Status
            FROM public.v_crime_resident_rate r
            LEFT JOIN public.crime_population_batch b USING (population_date, source_version)
            WHERE r.sal_code = @salCode AND r.year_ending = @yearEnding",
            new { salCode, yearEnding = periods[^1].YearEnding });
    }
    catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.UndefinedTable)
    {
        // Older databases can still serve the original counts during rollout.
    }

    if (residentRate?.IncidentsPer100k is not null)
    {
        try
        {
            residentRateBenchmark = await db.QuerySingleOrDefaultAsync<CrimeResidentRateBenchmark>(@"
                SELECT pct_rank AS PercentileRank, cohort_count AS CohortCount
                FROM public.v_crime_resident_rate_benchmark
                WHERE sal_code = @salCode AND year_ending = @yearEnding AND cohort_count > 1",
                new { salCode, yearEnding = residentRate.YearEnding });
        }
        catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.UndefinedTable)
        {
            // The rate can be displayed before the ranking view is installed.
        }
    }

    return Results.Ok(new CrimeResponse(
        SalCode: first.SalCode, SalName: first.SalName,
        StateName: first.StateName, GccsaName: first.GccsaName,
        Periods: periods,
        Benchmark: benchmark,
        ResidentRate: residentRate,
        ResidentRateBenchmark: residentRateBenchmark,
        DataNote: $"Recorded criminal incidents in {first.GccsaName} " +
                  (first.StateName == "New South Wales"
                      ? "(NSW BOCSAR, excluding transport regulatory offences), "
                      : "(VIC CSA), ") +
                  $"year ending June. The rate percentile compares suburbs with a published rate within {first.GccsaName}. " +
                  "The incident-count benchmark ranks total recorded incidents."));
});

// density — SAL-level usual-resident population per km2 (gross density over the
// suburb's total ABS area), with a within-city percentile so the raw number has
// a reference. Computed in v_population_density / v_density_benchmark.
app.MapGet("/api/suburbs/{salCode}/density", async (IDbConnection db, string salCode) =>
{
    var row = await db.QueryFirstOrDefaultAsync<DensityRow>(@"
        SELECT d.sal_code AS SalCode, d.sal_name AS SalName,
               d.state_name AS StateName, d.gccsa_name AS GccsaName,
               d.census_year AS CensusYear,
               d.total_persons AS TotalPersons,
               d.area_sqkm::float8 AS AreaSqkm,
               d.persons_per_sqkm::float8 AS PersonsPerSqkm,
               b.pct_rank::float8        AS PctRank,
               b.median_density::float8  AS MedianDensity,
               b.cohort_max::float8      AS CohortMax,
               b.cohort_count::int       AS CohortCount
        FROM v_population_density d
        LEFT JOIN v_density_benchmark b ON b.sal_code = d.sal_code
        WHERE d.sal_code = @salCode",
        new { salCode });

    if (row is null || row.PersonsPerSqkm is null)
        return Results.NotFound(new { error = $"Density data not available for: {salCode}" });

    return Results.Ok(new DensityResponse(
        SalCode: row.SalCode, SalName: row.SalName,
        StateName: row.StateName, GccsaName: row.GccsaName,
        CensusYear: row.CensusYear,
        TotalPersons: row.TotalPersons,
        AreaSqkm: row.AreaSqkm,
        PersonsPerSqkm: row.PersonsPerSqkm,
        Benchmark: row.PctRank is null ? null : new DensityBenchmark(
            PercentileRank: row.PctRank.Value,
            MedianDensity: row.MedianDensity,
            CohortMax: row.CohortMax,
            CohortCount: row.CohortCount),
        DataNote: "2021 ABS Census (GCP G01), usual-resident population divided by " +
                  "the suburb's total ABS area (gross density — includes parks, water " +
                  "and non-residential land). Percentile is within the same capital city."
    ));
});

// amenities — OpenStreetMap points of interest inside the suburb polygon, with a
// within-city density percentile so the raw count has a reference. Static OSM
// snapshot refreshed ~yearly by etl/etl_amenities.py. See v_amenity_profile /
// v_amenity_benchmark. Counts are bigint in the views, hence the ::int casts.
app.MapGet("/api/suburbs/{salCode}/amenities", async (IDbConnection db, string salCode) =>
{
    var row = await db.QueryFirstOrDefaultAsync<AmenityRow>(@"
        SELECT a.sal_code AS SalCode, a.sal_name AS SalName,
               a.state_name AS StateName, a.gccsa_name AS GccsaName,
               a.food_count::int      AS FoodCount,
               a.nightlife_count::int AS NightlifeCount,
               a.grocery_count::int   AS GroceryCount,
               a.total_count::int     AS TotalCount,
               a.total_per_sqkm::float8 AS TotalPerSqkm,
               b.pct_rank::float8       AS PctRank,
               b.median_density::float8 AS MedianDensity,
               b.cohort_max::float8     AS CohortMax,
               b.cohort_count::int      AS CohortCount
        FROM v_amenity_profile a
        LEFT JOIN v_amenity_benchmark b ON b.sal_code = a.sal_code
        WHERE a.sal_code = @salCode",
        new { salCode });

    if (row is null)
        return Results.NotFound(new { error = $"Amenity data not available for: {salCode}" });

    return Results.Ok(new AmenityResponse(
        SalCode: row.SalCode, SalName: row.SalName,
        StateName: row.StateName, GccsaName: row.GccsaName,
        Counts: new AmenityCounts(row.FoodCount, row.NightlifeCount,
                                  row.GroceryCount, row.TotalCount),
        TotalPerSqkm: row.TotalPerSqkm,
        Benchmark: row.PctRank is null ? null : new AmenityBenchmark(
            PercentileRank: row.PctRank.Value,
            MedianDensity: row.MedianDensity,
            CohortMax: row.CohortMax,
            CohortCount: row.CohortCount),
        DataNote: "Counts are OpenStreetMap points of interest inside the suburb " +
                  "boundary (community-sourced, indicative rather than exhaustive, " +
                  "refreshed periodically). The percentile ranks suburbs by amenities " +
                  "per km2 within the same capital city, so size doesn't distort the " +
                  "comparison."
    ));
});

// heatmap — full GeoJSON FeatureCollection, aggregated in Postgres and cached in
// Redis with database fallback; browser caching is managed by PublicCachePolicy.
app.MapGet("/api/suburbs/heatmap", async (IDbConnection db, string? city) =>
{
    var (cacheKey, gccsaFilter) = HeatmapScope.Resolve(city, cacheEnvironment, dataRevision);

    // 1. Try Redis. Any failure → log and fall through to the DB (fail-open).
    IDatabase? cache = null;
    try { cache = redisLazy is null ? null : (await redisLazy.Value).GetDatabase(); }
    catch (Exception ex) { app.Logger.LogWarning(ex, "Redis unavailable; serving heatmap from DB"); }

    if (cache is not null)
    {
        try
        {
            var hit = await cache.StringGetAsync(cacheKey);
            if (hit.HasValue)
                return Results.Content(hit!, "application/json");
        }
        catch (Exception ex) { app.Logger.LogWarning(ex, "Redis GET failed for {Key}", cacheKey); }
    }

    // 2. Build the whole FeatureCollection in Postgres — no fragile C# string
    //    concatenation, so quotes in any field are correctly escaped by Postgres.
    Task<string> QueryHeatmap(string rateRows) => db.QuerySingleAsync<string>($$"""
        WITH current_crime_rates AS (
            {{rateRows}}
        )
        SELECT json_build_object(
            'type', 'FeatureCollection',
            'crimeRateBands', (
                SELECT COALESCE(json_object_agg(gccsa_code, json_build_object(
                    'yearEnding', year_ending, 'cutoffs', cutoffs
                )), '{}'::json)
                FROM (SELECT DISTINCT gccsa_code, year_ending, cutoffs FROM current_crime_rates) bands
            ),
            'features', COALESCE(json_agg(json_build_object(
                'type', 'Feature',
                'properties', json_build_object(
                    'salCode',             s.sal_code,
                    'salName',             s.sal_name,
                    'gccsaCode',           s.gccsa_code,
                    'stateName',           s.state_name,
                    'residencyShiftIndex', t.residency_shift_index,
                    'trendLabel',          t.trend_label,
                    -- Amenities (OSM POI density, within-city percentile).
                    'amenityPctRank',      ab.pct_rank,
                    'amenityPerSqkm',      ap.total_per_sqkm,
                    'amenityTotalCount',   ap.total_count::int,
                    -- Crime (latest year-ending, within-city percentile by count).
                    'crimePctRank',        cb.pct_rank,
                    'crimeTotalIncidents', cb.total_incidents::int,
                    'crimeYearEnding',     cb.year_ending,
                    'crimeIncidentsPer100k', cr.incidents_per_100k,
                    'crimeRatePctRank',     CASE WHEN cr.cohort_count > 1 THEN cr.pct_rank END,
                    'crimeRateYearEnding',  cr.year_ending,
                    'crimeRateBand',        cr.map_band
                ),
                'geometry', ST_AsGeoJSON(ST_Simplify(s.geom::geometry, 0.001))::json
            )), '[]'::json)
        )::text
        FROM geo_sal s
        LEFT JOIN v_tenure_shift t ON t.sal_code = s.sal_code
        LEFT JOIN v_amenity_benchmark ab ON ab.sal_code = s.sal_code
        LEFT JOIN v_amenity_profile   ap ON ap.sal_code = s.sal_code
        -- Crime benchmark has one row per (suburb, year-ending); take each suburb's
        -- latest (per suburb, not a global MAX, since Sydney and Melbourne can be
        -- refreshed to different year-endings). Must be one DISTINCT ON pass, NOT a
        -- per-suburb LATERAL: the view's window functions block predicate pushdown,
        -- so a LATERAL recomputes the whole view per suburb (~28s vs ~0.2s).
        LEFT JOIN (
            SELECT DISTINCT ON (sal_code) sal_code, pct_rank, total_incidents, year_ending
            FROM v_crime_benchmark
            ORDER BY sal_code, year_ending DESC
        ) cb ON cb.sal_code = s.sal_code
        LEFT JOIN current_crime_rates cr ON cr.sal_code = s.sal_code
        WHERE s.gccsa_code = ANY(@gccsaFilter)
          AND s.geom IS NOT NULL
        """,
        new { gccsaFilter });

    string geojson;
    try
    {
        geojson = await QueryHeatmap("""
            SELECT sal_code, gccsa_code, year_ending, incidents_per_100k,
                   pct_rank, cohort_count, cutoffs, map_band
            FROM public.v_crime_resident_rate_benchmark
            WHERE is_latest_city_period AND gccsa_code = ANY(@gccsaFilter)
            """);
    }
    catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.UndefinedTable)
    {
        // Serve the existing map during rollout without caching the temporary fallback in Redis.
        geojson = await QueryHeatmap("""
            SELECT NULL::text AS sal_code, NULL::text AS gccsa_code, NULL::smallint AS year_ending,
                   NULL::numeric AS incidents_per_100k, NULL::float8 AS pct_rank, NULL::int AS cohort_count,
                   NULL::numeric[] AS cutoffs, NULL::int AS map_band
            WHERE false
            """);
        return Results.Content(geojson, "application/json");
    }

    // Redis write failures fall back to the computed response.
    if (cache is not null)
    {
        try { await cache.StringSetAsync(cacheKey, geojson, heatmapTtl); }
        catch (Exception ex) { app.Logger.LogWarning(ex, "Redis SET failed for {Key}", cacheKey); }
    }

    return Results.Content(geojson, "application/json");
});

// Rank/filter suburbs by demographic criteria (drives the agent's rank_suburbs
// tool: "find me a suburb with a big Vietnamese community and lots of uni grads").
// Language / birth-country are generalised via a whitelist enum→column map, so no
// ethnicity is hard-coded. WHERE/ORDER BY only ever interpolate whitelisted column
// expressions; all user-supplied values are Dapper-parameterised → no injection.
app.MapGet("/api/suburbs/rank", async (
    IDbConnection db,
    string? city,
    string? language,           // mandarin|cantonese|chinese|vietnamese|hindi|punjabi|arabic|korean|tamil|nepali|italian|greek|spanish
    decimal? minLanguagePct,    // applies to the chosen language
    string? bornCountry,        // china|india|vietnam|philippines|uk|southKorea|nepal
    decimal? minBornPct,
    decimal? minUniversityPct,
    string? trend,              // ownership|rental|stable
    decimal? maxRentedSharePct, // share of renters (NOT a rent price)
    string? sortBy,             // universityPct|languagePct|residencyShiftIndex|population
    int limit = 8) =>
{
    if (limit < 1 || limit > 20) limit = 8;

    var gccsa = GccsaScope.For(city);

    // enum → column (whitelist). Only a matched enum resolves to a column; the
    // column name comes from this switch, never from user text, so interpolating
    // it is safe. Add a line to support one more language/country.
    string? langCol = language?.ToLower() switch
    {
        "mandarin" => "mandarin_pct",
        "cantonese" => "cantonese_pct",
        "chinese" => "chinese_total_pct",
        "vietnamese" => "vietnamese_pct",
        "hindi" => "hindi_pct",
        "punjabi" => "punjabi_pct",
        "arabic" => "arabic_pct",
        "korean" => "korean_pct",
        "tamil" => "tamil_pct",
        "nepali" => "nepali_pct",
        "italian" => "italian_pct",
        "greek" => "greek_pct",
        "spanish" => "spanish_pct",
        _ => null,               // unknown language → filter ignored
    };
    string? bornCol = bornCountry?.ToLower() switch
    {
        "china" => "born_china_pct",
        "india" => "born_india_pct",
        "vietnam" => "born_vietnam_pct",
        "philippines" => "born_philippines_pct",
        "uk" => "born_uk_pct",
        "southkorea" => "born_south_korea_pct",
        "nepal" => "born_nepal_pct",
        _ => null,
    };

    // Only whitelisted column expressions get interpolated; user values go as params.
    var where = new List<string> { "gccsa_code = ANY(@gccsa)" };
    if (langCol is not null && minLanguagePct is not null)
        where.Add($"{langCol} >= @minLanguagePct");
    if (bornCol is not null && minBornPct is not null)
        where.Add($"{bornCol} >= @minBornPct");
    if (minUniversityPct is not null) where.Add("university_pct >= @minUniversityPct");
    if (maxRentedSharePct is not null) where.Add("rent_2021 <= @maxRentedSharePct");
    if (!string.IsNullOrWhiteSpace(trend))
        where.Add(trend.ToLower() switch
        {
            "ownership" => "residency_shift_index >= 1",
            "rental" => "residency_shift_index <= -1",
            "stable" => "residency_shift_index BETWEEN -1 AND 1",
            _ => "TRUE",
        });

    var orderBy = sortBy?.ToLower() switch
    {
        "languagepct" => langCol is not null ? $"{langCol} DESC NULLS LAST"
                                             : "university_pct DESC NULLS LAST",
        "residencyshiftindex" => "residency_shift_index DESC NULLS LAST",
        "population" => "population_2021 DESC NULLS LAST",
        "universitypct" => "university_pct DESC NULLS LAST",
        // No explicit sort: if a language/birth-country was chosen, sort by it so
        // the result actually reflects that community even when the caller (the
        // LLM) forgot to pass sortBy; otherwise fall back to university_pct.
        _ => langCol is not null ? $"{langCol} DESC NULLS LAST"
           : bornCol is not null ? $"{bornCol} DESC NULLS LAST"
           : "university_pct DESC NULLS LAST",
    };

    // Echo the chosen language/birth-country column under a fixed field name so the
    // agent can quote the number; NULL when no such filter was chosen.
    var langSelect = langCol is not null ? langCol : "NULL::numeric";
    var bornSelect = bornCol is not null ? bornCol : "NULL::numeric";

    var sql = $@"
        SELECT sal_code AS SalCode, sal_name AS SalName,
               gccsa_name AS GccsaName, state_name AS StateName,
               university_pct        AS UniversityPct,
               {langSelect}          AS LanguagePct,
               {bornSelect}          AS BornPct,
               rent_2021             AS RentedSharePct,
               residency_shift_index AS ResidencyShiftIndex,
               trend_label           AS TrendLabel,
               population_2021       AS Population
        FROM v_suburb_features
        WHERE {string.Join(" AND ", where)}
        ORDER BY {orderBy}
        LIMIT @limit";

    var rows = (await db.QueryAsync<SuburbRankRow>(sql, new
    {
        gccsa,
        minLanguagePct,
        minBornPct,
        minUniversityPct,
        maxRentedSharePct,
        limit
    })).ToArray();

    return Results.Ok(new
    {
        count = rows.Length,
        language,             // echo back so the agent/UI can phrase the result
        bornCountry,
        results = rows,
        dataNote = "Percentages are 2021 ABS census (SA2-sourced). 'rentedSharePct' " +
                   "is the share of dwellings rented, NOT a rent price."
    });
});

app.Run();

// ── Pure helpers (extracted so they can be unit-tested without a database) ───

/// <summary>
/// The project scope rule in one place: only Sydney (1GSYD) and Melbourne
/// (2GMEL) are in scope, and an absent/unknown city means "both".
/// </summary>
public static class GccsaScope
{
    public static readonly string[] All = { "1GSYD", "2GMEL" };

    public static string[] For(string? city) =>
        city?.ToLower() switch
        {
            "sydney" => new[] { "1GSYD" },
            "melbourne" => new[] { "2GMEL" },
            _ => All,
        };
}

/// <summary>
/// Maps the optional <c>?city</c> query param to its Redis cache key and the
/// GCCSA codes to filter on (via <see cref="GccsaScope"/>).
/// </summary>
public static class HeatmapScope
{
    public static (string CacheKey, string[] Gccsa) Resolve(string? city, string environment = "local", string revision = PublicCachePolicy.DefaultRevision)
    {
        var cacheKey = city?.ToLower() switch
        {
            "sydney" => "sydney",
            "melbourne" => "melbourne",
            _ => "all",
        };
        return ($"suburblens:{environment}:heatmap:v4:{revision}:{cacheKey}", GccsaScope.For(city));
    }
}

public static class PublicCachePolicy
{
    public const string DefaultRevision = "2026-12-06";
    private static readonly HashSet<string> Profiles = new(StringComparer.OrdinalIgnoreCase)
    {
        "tenure", "language", "birthcountry", "education", "housing-mix", "density", "amenities", "distances", "nearby"
    };

    public static string? HeaderFor(string method, string path, int statusCode, int ttlSeconds)
    {
        if (statusCode >= 400) return "no-store";
        if (statusCode != 200 || !HttpMethods.IsGet(method)) return null;
        if (path.TrimEnd('/').Equals("/api/suburbs/popular", StringComparison.OrdinalIgnoreCase))
            return "public, max-age=60";
        var parts = path.Trim('/').Split('/');
        if (parts.Length < 3 || !parts[0].Equals("api", StringComparison.OrdinalIgnoreCase)
            || !parts[1].Equals("suburbs", StringComparison.OrdinalIgnoreCase)) return null;
        var cacheable = parts.Length == 3 && parts[2].Equals("heatmap", StringComparison.OrdinalIgnoreCase)
            || parts.Length == 4 && Profiles.Contains(parts[3])
            || path.TrimEnd('/').Equals("/api/suburbs/tenure/batch", StringComparison.OrdinalIgnoreCase);
        return cacheable ? $"public, max-age={ttlSeconds}" : null;
    }
}

/// <summary>
/// Shared tenure query + mapping. The single and batch endpoints differ only in
/// the WHERE clause appended to <see cref="SelectPrefix"/>, and both project the
/// same nested <see cref="TenureResponse"/> via <see cref="Map"/>.
/// </summary>
internal static class TenureQuery
{
    public const string SelectPrefix = @"
        SELECT
            sal_code AS SalCode, sal_name AS SalName,
            state_name AS StateName, gccsa_name AS GccsaName,
            postcode AS Postcode,
            sa2_code AS Sa2Code, sa2_name AS Sa2Name,
            outright_2011 AS Outright2011, outright_2016 AS Outright2016, outright_2021 AS Outright2021,
            mortgage_2011 AS Mortgage2011, mortgage_2016 AS Mortgage2016, mortgage_2021 AS Mortgage2021,
            rent_2011 AS Rent2011, rent_2016 AS Rent2016, rent_2021 AS Rent2021,
            total_dwellings_2011 AS TotalDwellings2011,
            total_dwellings_2016 AS TotalDwellings2016,
            total_dwellings_2021 AS TotalDwellings2021,
            residency_shift_index AS ResidencyShiftIndex, trend_label AS TrendLabel
        FROM v_tenure_shift
        WHERE ";

    public static TenureResponse Map(TenureRow row) => new(
        SalCode: row.SalCode,
        SalName: row.SalName,
        StateName: row.StateName,
        GccsaName: row.GccsaName,
        Postcode: row.Postcode,
        Sa2Code: row.Sa2Code,
        Sa2Name: row.Sa2Name,
        Tenure: new TenureByYear(
            Outright: new YearValues(row.Outright2011, row.Outright2016, row.Outright2021),
            Mortgage: new YearValues(row.Mortgage2011, row.Mortgage2016, row.Mortgage2021),
            Rent: new YearValues(row.Rent2011, row.Rent2016, row.Rent2021),
            TotalDwellings: new YearCounts(row.TotalDwellings2011, row.TotalDwellings2016, row.TotalDwellings2021)
        ),
        ResidencyShiftIndex: row.ResidencyShiftIndex,
        TrendLabel: row.TrendLabel,
        DataNote: $"Cross-year data is based on the ABS SA2 '{row.Sa2Name}', which may include nearby suburbs."
    );
}

// ── DTOs ─────────────────────────────────────────────────────────────────────

record SuburbSearchResult(string SalCode, string SalName, string StateName, string GccsaName);

// Flat record Dapper maps directly from v_tenure_shift columns
record TenureRow(
    string SalCode, string SalName, string StateName, string GccsaName,
    string? Postcode,
    string Sa2Code, string Sa2Name,
    decimal? Outright2011, decimal? Outright2016, decimal? Outright2021,
    decimal? Mortgage2011, decimal? Mortgage2016, decimal? Mortgage2021,
    decimal? Rent2011, decimal? Rent2016, decimal? Rent2021,
    int? TotalDwellings2011, int? TotalDwellings2016, int? TotalDwellings2021,
    decimal? ResidencyShiftIndex, string TrendLabel);

// Nested response the frontend receives
record TenureResponse(
    string SalCode, string SalName, string StateName, string GccsaName,
    string? Postcode,
    string Sa2Code, string Sa2Name,
    TenureByYear Tenure,
    decimal? ResidencyShiftIndex, string TrendLabel, string DataNote);

record TenureByYear(YearValues Outright, YearValues Mortgage, YearValues Rent, YearCounts TotalDwellings);

record YearValues(decimal? Y2011, decimal? Y2016, decimal? Y2021);
record YearCounts(int? Y2011, int? Y2016, int? Y2021);

record NearbySuburbResult(
    string SalCode,
    string SalName,
    string StateName,
    string GccsaName,
    int DistanceMeters
);

record PoiDistanceResult(
    string Code,
    string Name,
    string? ShortName,
    string Category,       // "university" | "cbd"
    int DistanceMeters
);
record PoiDistancesResponse(string SalCode, PoiDistanceResult[] Distances);

record LanguageEntry(string Language, decimal? Pct);
record LanguageYearData(int? TotalPersons, LanguageEntry[] Languages);

record LanguageResponse(
    string SalCode, string SalName, string StateName, string GccsaName,
    string Sa2Code, string Sa2Name,
    LanguageYearData? Y2011, LanguageYearData? Y2016, LanguageYearData? Y2021,
    string DataNote
);

record LanguageRow(
    string SalCode, string SalName, string StateName, string GccsaName,
    string Sa2Code, string Sa2Name, short CensusYear, int? TotalPersons,
    decimal? EnglishOnlyPct, decimal? ArabicPct, decimal? AusIndigenousPct, decimal? BengaliPct,
    decimal? CantonesePct, decimal? MandarinPct, decimal? ChineseOtherPct, decimal? ChineseTotalPct,
    decimal? CroatianPct, decimal? FilipinosPct, decimal? FrenchPct, decimal? GermanPct,
    decimal? GreekPct, decimal? GujaratiPct, decimal? HindiPct, decimal? IndonesianPct,
    decimal? ItalianPct, decimal? JapanesePct, decimal? KoreanPct, decimal? MacedonianPct,
    decimal? MalayalamPct, decimal? NepaliPct, decimal? PersianDariPct, decimal? PortuguesePct,
    decimal? PunjabiPct, decimal? RussianPct, decimal? SerbianPct, decimal? SinhalesePct,
    decimal? SpanishPct, decimal? TagalogPct, decimal? TamilPct, decimal? ThaiPct,
    decimal? TurkishPct, decimal? UrduPct, decimal? VietnamesePct, decimal? OtherLanguagePct
);

record CountryEntry(string Country, decimal? Pct);
record BirthCountryYearData(int? TotalPersons, CountryEntry[] Countries);

record BirthCountryResponse(
    string SalCode, string SalName, string StateName, string GccsaName,
    string Sa2Code, string Sa2Name,
    BirthCountryYearData? Y2011, BirthCountryYearData? Y2016, BirthCountryYearData? Y2021,
    string DataNote
);

record BirthCountryRow(
    string SalCode, string SalName, string StateName, string GccsaName,
    string Sa2Code, string Sa2Name, short CensusYear, int? TotalPersons,
    decimal? AustraliaPct, decimal? ChinaPct, decimal? IndiaPct, decimal? NewZealandPct,
    decimal? PhilippinesPct, decimal? VietnamPct, decimal? UkPct, decimal? SouthAfricaPct,
    decimal? MalaysiaPct, decimal? SouthKoreaPct, decimal? ItalyPct, decimal? SriLankaPct,
    decimal? NepalPct, decimal? PakistanPct, decimal? HongKongPct, decimal? UsaPct,
    decimal? LebanonPct, decimal? IraqPct, decimal? GermanyPct, decimal? IndonesiaPct,
    decimal? BangladeshPct, decimal? AfghanistanPct, decimal? GreecePct, decimal? EgyptPct,
    decimal? FijiPct, decimal? CroatiaPct, decimal? IrelandPct, decimal? JapanPct,
    decimal? NetherlandsPct, decimal? PolandPct, decimal? SingaporePct, decimal? TaiwanPct,
    decimal? ThailandPct, decimal? CanadaPct, decimal? BornElsewherePct
);

record EducationLevel(string Label, decimal? Pct);
record EducationYearData(int? TotalPersons, decimal? UniversityPct, EducationLevel[] Levels);
record EducationBenchmark(
    double UniversityPct, double PercentileRank, double MedianPct,
    double CohortMax, int CohortCount, string CohortName);
record EducationBenchmarkRow(
    double UniversityPct, double PctRank, double MedianPct,
    double CohortMax, int CohortCount, string GccsaName);

record EducationResponse(
    string SalCode, string SalName, string StateName, string GccsaName,
    string Sa2Code, string Sa2Name,
    EducationYearData? Y2011, EducationYearData? Y2016, EducationYearData? Y2021,
    EducationBenchmark? Benchmark, string DataNote
);

record EducationRow(
    string SalCode, string SalName, string StateName, string GccsaName,
    string Sa2Code, string Sa2Name, short CensusYear, int? TotalPersons,
    decimal? PostgradDegPct, decimal? GradDipCertPct, decimal? BachDegPct,
    decimal? AdvDipDipPct, decimal? CertIIIIVPct, decimal? CertIIIPct,
    decimal? UniversityPct
);

record HousingMixData(
    int SeparateHouses,
    int SemiDetachedTownhouses,
    int Apartments,
    int OtherDwellings,
    int StructureNotStated,
    int TotalOccupiedPrivateDwellings,
    double? ApartmentsPer100Houses,
    double? ApartmentSharePct,
    double? TownhouseSharePct,
    double? CityMedianApartmentsPer100Houses,
    int AttachedDwellings,
    double? AttachedDwellingsPer100Houses,
    double? CityMedianAttachedDwellingsPer100Houses
);

record HousingMixResponse(
    string SalCode,
    string SalName,
    string StateName,
    string GccsaName,
    short CensusYear,
    HousingMixData Housing,
    string DataNote
);

record HousingMixRow(
    string SalCode,
    string SalName,
    string StateName,
    string GccsaName,
    short CensusYear,
    int SeparateHouses,
    int SemiDetachedTownhouses,
    int Apartments,
    int OtherDwellings,
    int StructureNotStated,
    int TotalOccupiedPrivateDwellings,
    double? ApartmentsPer100Houses,
    double? ApartmentSharePct,
    double? TownhouseSharePct,
    double? CityMedianApartmentsPer100Houses,
    int AttachedDwellings,
    double? AttachedDwellingsPer100Houses,
    double? CityMedianAttachedDwellingsPer100Houses
);

record CrimeCategory(string Category, int Incidents);
record CrimePeriod(short YearEnding, int Total, CrimeCategory[] Categories);
record CrimeBenchmark(
    int Total, double PercentileRank, double MedianTotal, int CohortMax, int CohortCount);
record CrimeBenchmarkRow(
    int TotalIncidents, double PctRank, double MedianTotal, int CohortMax, int CohortCount);
record CrimeResidentRate(
    short YearEnding, decimal? IncidentsPer100k, decimal? ResidentPopulation,
    string? PopulationDate, string? PopulationSource, string? PopulationSourceUrl,
    string? PopulationSourceVersion, string Status
);
record CrimeResidentRateBenchmark(double PercentileRank, int CohortCount);
record CrimeResponse(
    string SalCode, string SalName, string StateName, string GccsaName,
    CrimePeriod[] Periods, CrimeBenchmark? Benchmark, CrimeResidentRate? ResidentRate,
    CrimeResidentRateBenchmark? ResidentRateBenchmark, string DataNote
);
record CrimeRow(
    string SalCode, string SalName, string StateName, string GccsaName,
    short YearEnding, string OffenceCategory, int Incidents
);

record DensityRow(
    string SalCode, string SalName, string StateName, string GccsaName,
    short CensusYear, int? TotalPersons, double? AreaSqkm, double? PersonsPerSqkm,
    double? PctRank, double? MedianDensity, double? CohortMax, int? CohortCount
);
record DensityBenchmark(
    double PercentileRank, double? MedianDensity, double? CohortMax, int? CohortCount);
record DensityResponse(
    string SalCode, string SalName, string StateName, string GccsaName,
    short CensusYear, int? TotalPersons, double? AreaSqkm, double? PersonsPerSqkm,
    DensityBenchmark? Benchmark, string DataNote
);

record AmenityRow(
    string SalCode, string SalName, string StateName, string GccsaName,
    int FoodCount, int NightlifeCount, int GroceryCount, int TotalCount,
    double? TotalPerSqkm, double? PctRank, double? MedianDensity,
    double? CohortMax, int? CohortCount
);
record AmenityCounts(int Food, int Nightlife, int Grocery, int Total);
record AmenityBenchmark(
    double PercentileRank, double? MedianDensity, double? CohortMax, int? CohortCount);
record AmenityResponse(
    string SalCode, string SalName, string StateName, string GccsaName,
    AmenityCounts Counts, double? TotalPerSqkm,
    AmenityBenchmark? Benchmark, string DataNote
);

record PopularSuburb(string SalCode, string SalName, string StateName, string GccsaName, long ViewCount);

// Ranked-discovery row from v_suburb_features. LanguagePct / BornPct hold the
// percentage for whichever language / birth-country the caller chose (generic,
// not tied to any one community).
record SuburbRankRow(
    string SalCode, string SalName, string GccsaName, string StateName,
    decimal? UniversityPct, decimal? LanguagePct, decimal? BornPct,
    decimal? RentedSharePct, decimal? ResidencyShiftIndex,
    string TrendLabel, int? Population);
