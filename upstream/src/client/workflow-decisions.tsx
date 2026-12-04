/** The trusted operator's decision timeline for a source Issue or its accepted ticket. */
import type { WorkflowDecision } from '../core/workflow.ts'
import { usePanel } from './provider.tsx'
import { Section } from './widgets.tsx'

export function WorkflowDecisions({ decisions }: { decisions: WorkflowDecision[] }) {
  const { t } = usePanel()
  return <Section title={t('workflowDecisions')} count={decisions.length}>
    <ol className="dt-list">{decisions.map(item => <li key={item.id} className="dt-row">
      <details><summary>{item.outcome} · {item.rationale}</summary><pre>{JSON.stringify(item, null, 2)}</pre></details>
    </li>)}</ol>
  </Section>
}
