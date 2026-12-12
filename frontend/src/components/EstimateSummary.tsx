import type { EstimateOut } from '../api/types'

/** 估算结果（纯本地启发式，不代表真实计费）。 */
export function EstimateSummary({ estimate, chapter }: { estimate: EstimateOut; chapter: boolean }) {
  return (
    <div className="ndr-estimate" data-testid="estimate-summary">
      <h4>{chapter ? '整章估算（含未勾选窗口）' : '整段估算'}</h4>
      <dl>
        <dt>处理窗口</dt>
        <dd data-testid="estimate-windows">{estimate.window_count}</dd>
        <dt>目标对白</dt>
        <dd data-testid="estimate-targets">{estimate.target_count}</dd>
        <dt>预计输入</dt>
        <dd>{estimate.input_tokens} Tokens</dd>
        <dt>预计输出</dt>
        <dd>{estimate.output_tokens} Tokens</dd>
        <dt>合计</dt>
        <dd data-testid="estimate-total">{estimate.total_tokens} Tokens</dd>
      </dl>
      <p className="hint">思考和重试可能增加用量，计费以模型服务为准。</p>
      {(estimate.notes ?? []).length > 0 && (
        <details className="hint">
          <summary>估算方法与限制</summary>
          <ul>
            {estimate.notes?.map(note => <li key={note}>{note}</li>)}
          </ul>
        </details>
      )}
    </div>
  )
}
