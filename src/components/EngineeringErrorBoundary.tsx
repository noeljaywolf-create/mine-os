import { Component, type ReactNode } from 'react';
import { useMineStore } from '../store/mineStore';

export class EngineeringErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(error: Error) { return { error: error.message }; }
  override render() {
    if (this.state.error) return <div role="alert" className="m-6 rounded-[2px] border border-signal-amber bg-ink-850 p-6 text-ink-100">
      <h1 className="text-lg font-semibold text-ink-50">Engineering model could not evaluate these inputs</h1>
      <p className="my-3 font-mono text-sm text-signal-amber">{this.state.error}</p>
      <p className="text-sm">No numerical result should be inferred from this failed evaluation.</p>
      <button className="mt-4 rounded-[2px] border border-signal-amber bg-signal-amber px-3 py-2 font-semibold text-ink-950 hover:bg-[#e8a93c]" onClick={() => {
        const state = useMineStore.getState();
        // 'scn-baseline' does not exist in every core (e.g. empty/pilot cores use
        // a different baseline id or none), so resolve an existing scenario
        // instead of hard-coding an id that switchScenario would silently ignore.
        const target = state.scenarios.find((s) => s.isBaseline)?.id ?? state.scenarios[0]?.id;
        if (target) state.switchScenario(target);
        state.clearSelection();
        this.setState({ error: null });
      }}>Return to reference scenario</button>
    </div>;
    return this.props.children;
  }
}
