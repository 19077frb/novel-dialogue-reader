import type { SpeakerLegendItemOut } from '../api/types'
import { colorForIndex, labelText } from '../styles/palette'
import { CollapsibleBlock } from './CollapsibleBlock'
import { PaginatedItems } from './ListPagination'
import './speakerLegend.css'

const PAGE_SIZE = 5

/**
 * 说话人图例：完全由后端 `legend` 驱动。
 *
 * - 每个分组给一个场景内稳定的色号；颜色和编号只来自真实投影，不在这里凭空生成。
 * - 点击某一项是纯前端定位（滚动到该分组首次发言处），不会发起任何模型调用。
 */
export interface SpeakerLegendProps {
  legend: SpeakerLegendItemOut[]
  onFocus?: (item: SpeakerLegendItemOut) => void
}

export function SpeakerLegend({ legend, onFocus }: SpeakerLegendProps) {
  if (legend.length === 0) {
    return (
      <p className="hint" data-testid="speaker-legend-empty">
        当前范围内还没有可显示的说话人分组。
      </p>
    )
  }
  const list = (
    <PaginatedItems label="说话人图例" scope={legend.map(item => item.group_id).join('|')} pageSize={PAGE_SIZE}
      listTag="ul" className="ndr-speaker-legend">
      {legend.map((item) => {
        const color = colorForIndex(item.color_index)
        const canLocate = Boolean(onFocus && item.first_quote_id)
        const details = item.description ? `${item.label}：${item.description}` : item.label
        return (
          <li key={item.group_id} data-testid="speaker-legend-item" data-group-id={item.group_id}>
            <button
              type="button"
              className="ndr-legend-button"
              onClick={() => onFocus?.(item)}
              disabled={!canLocate}
              aria-label={canLocate ? `跳到${item.label}的首句对白，共 ${item.quote_count} 句` : undefined}
              title={canLocate ? details : `${details}；当前仅展示人物信息。`}
            >
              <span
                className="ndr-legend-swatch"
                data-testid="speaker-swatch"
                style={color ? { background: color } : undefined}
                aria-hidden="true"
              />
              <span className="ndr-legend-label">{labelText(item.label)}</span>
              <span className="hint">{item.quote_count} 句</span>
            </button>
          </li>
        )
      })}
    </PaginatedItems>
  )
  return (
    <div className="ndr-speakers" data-testid="speaker-legend">
      {legend.length > PAGE_SIZE ? (
        <CollapsibleBlock title={`说话人图例（${legend.length} 组）`} defaultOpen={false}>
          {list}
        </CollapsibleBlock>
      ) : (
        <div className="ndr-speakers-inline">
          <span className="hint">说话人</span>
          {list}
        </div>
      )}
    </div>
  )
}
