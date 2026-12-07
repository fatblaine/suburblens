import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom'
import { lazy, Suspense, useEffect } from 'react'
import LoadErrorBoundary from './components/LoadErrorBoundary'
import SuburbDetailLayout from './components/SuburbDetailLayout'
import { loadComparePage, loadSuburbDetailPage } from './lib/routeImports'
import { seedPrerenderedTenure } from './lib/prerenderTenure'
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client'
import { DAY, persistenceMaxAge } from './lib/queryPolicy'
import { createPublicQueryClient } from './lib/queryClient'
import { PERSISTENCE_BUSTER, publicPersister } from './lib/queryPersistence'
import HomePage from './pages/HomePage'
import AuthBadge from './components/AuthBadge'
import { trackPageView } from './lib/analytics'

const SuburbDetailPage = lazy(loadSuburbDetailPage)
const ComparePage = lazy(loadComparePage)
const MapPage = lazy(() => import('./pages/MapPage'))
const LoginPage = lazy(() => import('./pages/LoginPage'))
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage'))
const PrivacyPage = lazy(() => import('./pages/PrivacyPage'))
const AboutPage = lazy(() => import('./pages/AboutPage'))
const MethodologyPage = lazy(() => import('./pages/MethodologyPage'))
const BrowsePage = lazy(() => import('./pages/BrowsePage'))
const RedirectPage = lazy(() => import('./pages/RedirectPage'))

const queryClient = createPublicQueryClient()
const prerenderSeed = document.getElementById('suburb-tenure-seed')
seedPrerenderedTenure(queryClient, location.pathname, prerenderSeed?.textContent ?? null)

// GA4 is loaded with send_page_view:false, so in-app navigations report nothing
// unless we send page_view ourselves. Must live inside BrowserRouter (uses
// useLocation). The setTimeout defers one tick so PageMeta has swapped
// document.title for the new route before we read it.
function RouteTracker() {
  const { pathname, search } = useLocation()
  useEffect(() => {
    // /r/:code is a bounce, not a real page — skip it so GA keeps only the
    // UTM'd target the redirect lands on.
    if (pathname.startsWith('/r/')) return
    const id = setTimeout(() => trackPageView(pathname + search), 0)
    return () => clearTimeout(id)
  }, [pathname, search])
  return null
}

function RouteContent({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation()
  return (
    <LoadErrorBoundary resetKey={pathname}>
      <Suspense fallback={<main className="min-h-screen px-6 py-24 text-muted" role="status">Loading page…</main>}>
        {children}
        <RouteTracker />
      </Suspense>
    </LoadErrorBoundary>
  )
}

export default function App() {
  return (
    <PersistQueryClientProvider client={queryClient} persistOptions={{
      persister: publicPersister,
      buster: PERSISTENCE_BUSTER,
      maxAge: DAY,
      dehydrateOptions: {
        shouldDehydrateQuery: query => query.state.status === 'success' && persistenceMaxAge(query.queryKey) !== undefined,
        shouldDehydrateMutation: () => false,
      },
    }}>
      <BrowserRouter>
        <AuthBadge />
        <RouteContent>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/reset-password" element={<ResetPasswordPage />} />

            {/* Every data page is public: a shared link has to open cold, and
                /api/suburbs/* serves all of this without a token anyway.
                Signing in only buys the AI assistant. */}
            <Route path="/" element={<HomePage />} />
            <Route path="/suburb/:salCode" element={<SuburbDetailLayout><SuburbDetailPage /></SuburbDetailLayout>} />
            <Route path="/suburbs" element={<BrowsePage />} />
            <Route path="/compare" element={<ComparePage />} />
            <Route path="/map" element={<MapPage />} />

            {/* Promo short links: /r/:code resolves via Supabase, then does a
                full-page redirect to the UTM'd target. See short-link-plan.md. */}
            <Route path="/r/:code" element={<RedirectPage />} />

            {/* Must stay reachable signed-out: the Chrome Web Store listing links
                here, and reviewers open it without an account. */}
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/about" element={<AboutPage />} />
            <Route path="/methodology" element={<MethodologyPage />} />
          </Routes>
        </RouteContent>
      </BrowserRouter>
    </PersistQueryClientProvider>
  )
}
