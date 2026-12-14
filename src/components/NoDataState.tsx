import { TriangleAlert } from 'lucide-react';
import { EmptyState } from '../design-system';

/**
 * Solid, visible empty state for modules whose required mine entities
 * (pumps, sumps, zones, sensors) are not loaded. Rendering this instead of
 * indexing into a missing `[0]` / `find(...)!` result avoids the
 * "Cannot read properties of undefined (reading 'id')" crash and never
 * fabricates a numerical result from absent equipment.
 */
export function NoDataState({
  title,
  detail,
}: {
  title: string;
  detail?: string;
}) {
  return (
    <EmptyState
      icon={<TriangleAlert size={20} />}
      title={title}
      detail={detail ?? 'No mine equipment is loaded for this view. Enable Synthetic demo data in Telemetry & Integrations, load a pilot bundle, or connect a live gateway, then return here.'}
    />
  );
}
