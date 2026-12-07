import { fireEvent, render, screen } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import SuburbDetailLayout from './SuburbDetailLayout'

vi.mock('../api/suburbs', () => ({ useSuburbTenure: () => ({}) }))

it('starts a new suburb at the top without resetting scroll on a tab change or back navigation', () => {
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  try {
    render(
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<Link to="/suburb/10099" state={{ mapReturn: '/' }}>Open suburb</Link>} />
          <Route path="/suburb/:salCode" element={
            <SuburbDetailLayout><Link to="?tab=distances" replace>Local Area</Link></SuburbDetailLayout>
          } />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('link', { name: 'Open suburb' }))
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, left: 0, behavior: 'instant' })

    fireEvent.click(screen.getByRole('link', { name: 'Local Area' }))
    expect(scrollTo).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '← Back to map' }))
    expect(screen.getByRole('link', { name: 'Open suburb' })).toBeInTheDocument()
    expect(scrollTo).toHaveBeenCalledTimes(1)
  } finally {
    scrollTo.mockRestore()
  }
})
