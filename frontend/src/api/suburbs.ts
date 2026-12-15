import { queryOptions, useQuery, useQueries, useQueryClient } from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import type { FeatureCollection, Polygon, MultiPolygon } from 'geojson'
import type { SuburbSearchResult, TenureResponse, NearbySuburbsResponse, PoiDistancesResponse, LanguageResponse, BirthCountryResponse, EducationResponse, HousingMixResponse, CrimeResponse, DensityResponse, AmenityResponse } from '../types/api'
import { supabase } from '../lib/supabase'
import { API_BASE, CACHE_POLICY, DAY, HttpError, publicApiUrl, publicKey, retryPublicQuery } from '../lib/queryPolicy'
import type { MapCity } from '../lib/mapView'

async function fetchJson<T>(path: string, errorMsg = 'Request failed', signal?: AbortSignal): Promise<T> {
    const res = await fetch(publicApiUrl(path), { signal })
    if (!res.ok) throw new HttpError(errorMsg, res.status)
    return res.json()
}

const DEFAULT_MAP_CITY_TIMEOUT_MS = 500

async function fetchDefaultMapCity(): Promise<MapCity> {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), DEFAULT_MAP_CITY_TIMEOUT_MS)

    try {
        const response = await fetch(`${API_BASE}/api/map/default-city`, {
            signal: controller.signal,
            cache: 'no-store',
        })
        if (!response.ok) return 'sydney'

        const payload: { city?: unknown } | null = await response.json()
        return payload?.city === 'melbourne' ? 'melbourne' : 'sydney'
    } catch {
        return 'sydney'
    } finally {
        window.clearTimeout(timeout)
    }
}

export function useDefaultMapCity(enabled: boolean) {
    return useQuery({
        queryKey: ['default-map-city'],
        queryFn: fetchDefaultMapCity,
        enabled,
        staleTime: Infinity,
        gcTime: Infinity,
        retry: false,
        networkMode: 'always',
    })
}

type ProfileKind = 'language' | 'birthcountry' | 'education' | 'housingMix' | 'crime' | 'density' | 'amenities'

const PROFILE: Record<ProfileKind, { path: string; error: string }> = {
    language:     { path: 'language',     error: 'Failed to fetch suburb language data.' },
    birthcountry: { path: 'birthcountry', error: 'Failed to fetch suburb birth country data.' },
    education:    { path: 'education',     error: 'Failed to fetch suburb education data.' },
    housingMix:   { path: 'housing-mix',   error: 'Failed to fetch suburb housing mix data.' },
    crime:        { path: 'crime',         error: 'Failed to fetch suburb crime data.' },
    density:      { path: 'density',       error: 'Failed to fetch suburb density data.' },
    amenities:    { path: 'amenities',     error: 'Failed to fetch suburb amenity data.' },
}

function profileQuery<T>(kind: ProfileKind, salCode: string | undefined) {
    const meta = PROFILE[kind]
    const path = `/api/suburbs/${salCode}/${meta.path}`
    return {
        queryKey: kind === 'crime' ? publicKey('suburb-crime', salCode, 'rate-rank') : publicKey(`suburb-${meta.path}`, salCode),
        queryFn: ({ signal }: { signal: AbortSignal }) => fetchJson<T>(kind === 'crime' ? `${path}?rateVersion=1` : path, meta.error, signal),
        enabled: !!salCode,
        ...(kind === 'crime' ? CACHE_POLICY.crime : kind === 'amenities' ? CACHE_POLICY.amenities : CACHE_POLICY.census),
        retry: retryPublicQuery,
    }
}

export function useSuburbSearch(query: string, enabled = true) {
    const normalized = query.trim()
    return useQuery<SuburbSearchResult[]>({
        queryKey: publicKey('suburbSearch', normalized),
        queryFn: ({ signal }) => fetchJson<SuburbSearchResult[]>(
            `/api/suburbs/search?q=${encodeURIComponent(normalized)}`, 'Failed to search suburbs.', signal),
        enabled: enabled && normalized.length >= 2,
        ...CACHE_POLICY.search,
        retry: retryPublicQuery,
    })
}

export function tenureOptions(salCode: string | undefined, enabled = true) {
    return queryOptions({
        queryKey: publicKey('suburb-tenure', salCode),
        queryFn: ({ signal }) => fetchJson<TenureResponse>(`/api/suburbs/${salCode}/tenure`, 'Failed to fetch suburb tenure data.', signal),
        enabled: !!salCode && enabled,
        ...CACHE_POLICY.census,
        retry: retryPublicQuery,
    })
}

export function useSuburbTenure(salCode: string | undefined, enabled = true) {
    return useQuery(tenureOptions(salCode, enabled))
}

export function useNearbySuburbs(salCode: string | undefined, limit = 5, enabled = false) {
    return useQuery<NearbySuburbsResponse>({
        queryKey: publicKey('nearby', salCode, limit),
        queryFn: ({ signal }) => fetchJson<NearbySuburbsResponse>(`/api/suburbs/${salCode}/nearby?limit=${limit}`, 'Failed to fetch nearby suburbs.', signal),
        enabled: !!salCode && enabled,
        ...CACHE_POLICY.census,
        retry: retryPublicQuery,
    })
}

export function useSuburbDistances(salCode: string | undefined) {
    return useQuery<PoiDistancesResponse>({
        queryKey: publicKey('distances', salCode),
        queryFn: ({ signal }) => fetchJson<PoiDistancesResponse>(`/api/suburbs/${salCode}/distances`, 'Failed to fetch suburb distances.', signal),
        enabled: !!salCode,
        ...CACHE_POLICY.census,
        retry: retryPublicQuery,
    })
}

export function useSuburbLanguage(salCode: string | undefined) {
    return useQuery<LanguageResponse>(profileQuery<LanguageResponse>('language', salCode))
}

export function useSuburbBirthCountry(salCode: string | undefined) {
    return useQuery<BirthCountryResponse>(profileQuery<BirthCountryResponse>('birthcountry', salCode))
}

export function useSuburbEducation(salCode: string | undefined) {
    return useQuery<EducationResponse>(profileQuery<EducationResponse>('education', salCode))
}

export function useSuburbHousingMix(salCode: string | undefined) {
    return useQuery<HousingMixResponse>(profileQuery<HousingMixResponse>('housingMix', salCode))
}

export function useSuburbCrime(salCode: string | undefined) {
    return useQuery<CrimeResponse>(profileQuery<CrimeResponse>('crime', salCode))
}

export function useSuburbDensity(salCode: string | undefined) {
    return useQuery<DensityResponse>(profileQuery<DensityResponse>('density', salCode))
}

export function useSuburbAmenities(salCode: string | undefined) {
    return useQuery<AmenityResponse>(profileQuery<AmenityResponse>('amenities', salCode))
}

export interface CompareReportRow {
    tenure: TenureResponse
    housingMix?: HousingMixResponse
    language?: LanguageResponse
    birthCountry?: BirthCountryResponse
    education?: EducationResponse
    crime?: CrimeResponse
    amenities?: AmenityResponse
}

export function useCompareReport(
    salCodes: string[],
    tenure: TenureResponse[] | undefined,
) {
    const housingMix = useQueries({
        queries: salCodes.map(code => profileQuery<HousingMixResponse>('housingMix', code)),
    })
    const language = useQueries({
        queries: salCodes.map(code => profileQuery<LanguageResponse>('language', code)),
    })
    const birthCountry = useQueries({
        queries: salCodes.map(code => profileQuery<BirthCountryResponse>('birthcountry', code)),
    })
    const education = useQueries({
        queries: salCodes.map(code => profileQuery<EducationResponse>('education', code)),
    })
    const crime = useQueries({
        queries: salCodes.map(code => profileQuery<CrimeResponse>('crime', code)),
    })
    const amenities = useQueries({
        queries: salCodes.map(code => profileQuery<AmenityResponse>('amenities', code)),
    })

    const rows: CompareReportRow[] = (tenure ?? []).map(t => {
        const i = salCodes.indexOf(t.salCode)
        return {
            tenure: t,
            housingMix: i >= 0 ? housingMix[i]?.data : undefined,
            language: i >= 0 ? language[i]?.data : undefined,
            birthCountry: i >= 0 ? birthCountry[i]?.data : undefined,
            education: i >= 0 ? education[i]?.data : undefined,
            crime: i >= 0 ? crime[i]?.data : undefined,
            amenities: i >= 0 ? amenities[i]?.data : undefined,
        }
    })

    const isPending =
        housingMix.some(q => q.isPending) ||
        language.some(q => q.isPending) ||
        birthCountry.some(q => q.isPending) ||
        education.some(q => q.isPending) ||
        crime.some(q => q.isPending) ||
        amenities.some(q => q.isPending)

    return { rows, isPending }
}

export function tenureBatchOptions(client: QueryClient, salCodes: string[]) {
    const codes = [...new Set(salCodes)].sort()
    const stateFor = (code: string) => client.getQueryState<TenureResponse>(publicKey('suburb-tenure', code))
    const cached = codes.map(stateFor)
    const complete = codes.length > 0 && cached.every(state => state?.data)
    return queryOptions({
        queryKey: publicKey('suburb-tenure-batch', codes),
        initialData: complete ? cached.map(state => state!.data!) : undefined,
        initialDataUpdatedAt: complete ? Math.min(...cached.map(state => state!.dataUpdatedAt)) : undefined,
        queryFn: async ({ signal }) => {
            const startedAt = Date.now()
            const previousCounts = new Map(codes.map(code => [code, stateFor(code)?.dataUpdateCount ?? 0]))
            const missing = codes.filter(code => {
                const state = stateFor(code)
                return !state?.data || state.isInvalidated || startedAt - state.dataUpdatedAt >= DAY
            })
            if (missing.length) {
                const params = new URLSearchParams()
                missing.forEach(code => params.append('salCodes', code))
                const rows = await fetchJson<TenureResponse[]>(`/api/suburbs/tenure/batch?${params}`, 'Failed to fetch batch tenure data.', signal)
                if (signal.aborted) throw signal.reason
                for (const row of rows) {
                    if (!missing.includes(row.salCode)) continue
                    const previous = stateFor(row.salCode)
                    if (!previous || previous.dataUpdateCount === previousCounts.get(row.salCode)) {
                        client.setQueryData(publicKey('suburb-tenure', row.salCode), row, { updatedAt: startedAt })
                    }
                }

                const returned = new Set(rows.map(row => row.salCode))
                return codes.flatMap(code => {
                    const data = stateFor(code)?.data
                    return data && (!missing.includes(code) || returned.has(code)) ? [data] : []
                })
            }
            return codes.flatMap(code => stateFor(code)?.data ? [stateFor(code)!.data!] : [])
        },
        enabled: codes.length > 0,
        ...CACHE_POLICY.census,
        // Reusing singles must preserve the oldest entry's freshness budget.
        staleTime: query => Math.max(0, Math.min(
            ...codes.map(code => stateFor(code)?.dataUpdatedAt || query.state.dataUpdatedAt),
        ) + DAY - query.state.dataUpdatedAt),
        retry: retryPublicQuery,
    })
}

export function useSuburbTenureBatch(salCodes: string[]) {
    return useQuery({
        ...tenureBatchOptions(useQueryClient(), salCodes),
        select: rows => [...new Set(salCodes)].flatMap(code => {
            const row = rows.find(row => row.salCode === code)
            return row ? [row] : []
        }),
    })
}

export type HeatmapCity = 'sydney' | 'melbourne' | 'all'
export interface CrimeRateBands {
    yearEnding: number
    cutoffs: number[]
}

type HeatmapData = FeatureCollection<Polygon | MultiPolygon> & {
    crimeRateBands?: Partial<Record<'1GSYD' | '2GMEL', CrimeRateBands>>
}

export function heatmapOptions(city: HeatmapCity) {
    return queryOptions({
        queryKey: publicKey('heatmap', city, 'crime-rate'),
        queryFn: ({ signal }) => fetchJson<HeatmapData>(
            `/api/suburbs/heatmap?rateVersion=1${city === 'all' ? '' : `&city=${city}`}`, 'Failed to load heatmap data.', signal),
        ...CACHE_POLICY.heatmap,
        retry: retryPublicQuery,
    })
}

export interface SuburbListEntry {
    salCode: string
    salName: string
    gccsaCode: string
    stateName: string
}

export function useAllSuburbs() {
    return useQuery({
        ...heatmapOptions('all'),
        select: geojson => geojson.features.map(f => ({
                salCode: String(f.properties?.salCode ?? ''),
                salName: String(f.properties?.salName ?? ''),
                gccsaCode: String(f.properties?.gccsaCode ?? ''),
                stateName: String(f.properties?.stateName ?? ''),
            } satisfies SuburbListEntry)),
    })
}

export async function recordSuburbView(salCode: string) {
    const key = `sv:${salCode}`
    if (sessionStorage.getItem(key)) {
        if (import.meta.env.DEV) console.log('[suburb_views] skipped, already recorded this tab:', salCode)
        return
    }
    sessionStorage.setItem(key, '1')

    try {
        if (import.meta.env.DEV) console.log('[suburb_views] inserting', salCode)
        const { error } = await supabase.from('suburb_views').insert({ sal_code: salCode })
        if (error) throw error
        if (import.meta.env.DEV) console.log('[suburb_views] ok', salCode)
    } catch (e) {

        sessionStorage.removeItem(key)
        if (import.meta.env.DEV) console.warn('[suburb_views] insert failed:', e)
    }
}

export interface PopularSuburb extends SuburbSearchResult {
    viewCount: number
}

export function usePopularSuburbs(limit = 8) {
    return useQuery<PopularSuburb[]>({
        queryKey: publicKey('popular-suburbs', limit),
        queryFn: async ({ signal }) => (await fetchJson<PopularSuburb[]>(
            '/api/suburbs/popular', 'Failed to fetch popular suburbs', signal,
        )).slice(0, Math.min(8, Math.max(0, limit))),
        ...CACHE_POLICY.popular,
        retry: 0,
    })
}
