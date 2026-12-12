import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SpeakerLegend } from '../src/components/SpeakerLegend'

describe('SpeakerLegend tooltips', () => {
  it('只读人物图例的禁用说明保留人物描述', () => {
    render(<SpeakerLegend legend={[{
      group_id: 'g1', label: '悠太', scene_id: 's1', color_index: 0,
      first_quote_id: 'q1', description: '书店店员', quote_count: 2,
    }]} />)
    const button = screen.getByRole('button')
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('title', '悠太：书店店员；当前仅展示人物信息。')
  })
  it('显示姓名和人物描述，格式与正文提示一致', () => {
    render(<SpeakerLegend onFocus={vi.fn()} legend={[{
      group_id: 'g1', label: '浅村悠太', scene_id: 's1', color_index: 0,
      first_quote_id: 'q1', description: '本章第一人称叙述者，书店店员', quote_count: 104,
    }]} />)
    expect(screen.getByRole('button')).toHaveAttribute(
      'title', '浅村悠太：本章第一人称叙述者，书店店员',
    )
  })

  it('没有人物描述时回退到姓名，不显示内部引语ID', () => {
    render(<SpeakerLegend onFocus={vi.fn()} legend={[{
      group_id: 'g1', label: '轻浮男客', scene_id: 's1', color_index: 0,
      first_quote_id: 'q1', description: '', quote_count: 7,
    }]} />)
    expect(screen.getByRole('button')).toHaveAttribute('title', '轻浮男客')
  })

  it('长图例默认收起，按组分页，同名组各自定位且只显示一次姓名', () => {
    const legend = Array.from({ length: 6 }, (_, index) => ({
      group_id: `g${index}`, label: '林舟', scene_id: `s${index}`, color_index: index,
      first_quote_id: `q${index}`, description: `人物说明 ${index}`, quote_count: index + 1,
    }))
    const onFocus = vi.fn()
    const view = render(<SpeakerLegend onFocus={onFocus} legend={legend} />)
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /展开说话人图例/ }))
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    const first = screen.getByTitle('林舟：人物说明 0')
    expect(first).toHaveTextContent(/^〔林舟〕\s*1 句$/)
    expect(first).toHaveAccessibleName('跳到林舟的首句对白，共 1 句')
    fireEvent.click(first)
    expect(onFocus).toHaveBeenCalledWith(legend[0])
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)
    fireEvent.click(screen.getByTitle('林舟：人物说明 5'))
    expect(onFocus).toHaveBeenLastCalledWith(legend[5])
    view.rerender(<SpeakerLegend onFocus={onFocus} legend={[legend[0], ...legend.slice(1).reverse()]} />)
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
  })
})
