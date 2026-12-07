import { Component, type ReactNode } from 'react'

export default class LoadErrorBoundary extends Component<
  { children: ReactNode; resetKey?: string },
  { failed: boolean; resetKey?: string }
> {
  state = { failed: false, resetKey: this.props.resetKey }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  static getDerivedStateFromProps({ resetKey }: { resetKey?: string }, state: { resetKey?: string }) {
    return state.resetKey === resetKey ? null : { resetKey, failed: false }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="p-6 text-muted" role="alert">
        <p>This content could not load.</p>
        <button className="mt-3 text-lemon underline" onClick={() => window.location.reload()}>
          Reload page
        </button>
      </div>
    )
  }
}
