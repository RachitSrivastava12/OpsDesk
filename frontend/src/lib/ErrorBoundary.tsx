import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** When this value changes (e.g. the route), a failed boundary resets and tries again. */
  resetKey?: string;
  /** "page" renders inside the app shell so navigation keeps working; "app" is the last resort. */
  scope?: 'page' | 'app';
}

interface State {
  error: Error | null;
}

/**
 * Contains render errors so one broken component cannot blank the whole application.
 * React unmounts the entire tree on an uncaught render error; this keeps the rest of the UI alive
 * and offers concrete recovery actions.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('OpsDesk screen error', error, info.componentStack);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  private retry = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const page = this.props.scope === 'page';
    return (
      <div className={page ? 'page-error' : 'screen-error'} role="alert">
        <div className="screen-error-panel">
          <span className="eyebrow">{page ? 'This page failed to load' : 'OPS / RECOVERY'}</span>
          <h1>We couldn’t show this screen.</h1>
          <p>
            Nothing was lost: your data and any running agents are unaffected. Try again, or go back to the overview.
            {page && ' The rest of the app keeps working.'}
          </p>
          <details className="screen-error-details">
            <summary>Technical details</summary>
            <code>{error.message || String(error)}</code>
          </details>
          <div className="row wrap">
            <button type="button" className="btn btn-primary" onClick={this.retry}>
              Try again
            </button>
            {page ? (
              <a className="btn" href="/app/overview">
                Go to overview
              </a>
            ) : (
              <button type="button" className="btn" onClick={() => location.reload()}>
                Reload page
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
