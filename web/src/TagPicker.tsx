import { useMemo, useState, type ReactNode } from 'react'
import { Input, Popover, Space, Tag } from 'antd'
import { CheckOutlined, DownOutlined, PlusOutlined } from '@ant-design/icons'
import { Button } from './Button'
import './tagPicker.css'

export type TagOption<T extends string | number = string> = {
  label: string
  value: T
  color?: string
  disabled?: boolean
}

export const GRADE_PRESETS = ['高一', '高二', '高三', '初一', '初二', '初三']
export const SUBJECT_PRESETS = ['语文', '数学', '英语', '物理', '化学', '生物', '政治', '历史', '地理']

const COLOR_SWATCH: Record<string, string> = {
  blue: '#1677ff',
  purple: '#722ed1',
  geekblue: '#2f54eb',
  cyan: '#13c2c2',
  green: '#52c41a',
  gold: '#faad14',
  orange: '#fa8c16',
  volcano: '#fa541c',
  red: '#f5222d',
  magenta: '#eb2f96',
  lime: '#a0d911',
  default: '#94a3b8',
}

function resolveColor(color?: string) {
  if (!color) return undefined
  return COLOR_SWATCH[color] || color
}

export function TagPicker<T extends string | number = string>({
  options,
  value,
  onChange,
  allowClear = false,
  clearLabel,
  allowCustom = false,
  customPlaceholder = '点击上方标签快速填充，或输入自定义内容',
  maxLength = 100,
  disabled = false,
  emptyText = '暂无可选项',
  compact = false,
  collapseThreshold = 8,
  menuPlaceholder = '选择标签',
  'aria-label': ariaLabel,
}: {
  options: TagOption<T>[]
  value?: T
  onChange?: (value: T | undefined) => void
  allowClear?: boolean
  clearLabel?: string
  allowCustom?: boolean
  customPlaceholder?: string
  maxLength?: number
  disabled?: boolean
  emptyText?: ReactNode
  compact?: boolean
  collapseThreshold?: number
  menuPlaceholder?: string
  'aria-label'?: string
}) {
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState(false)
  const useDropdown = options.length > collapseThreshold
  const showSearch = useDropdown || options.length > 24

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return options
    return options.filter(opt => opt.label.toLowerCase().includes(q))
  }, [options, search])

  const selectedText = typeof value === 'string' ? value : ''
  const selectedOption = options.find(opt => opt.value === value)

  if (useDropdown) {
    const selectedDot = resolveColor(selectedOption?.color)
    const content = (
      <div className="tag-picker-menu">
        <Input.Search
          size="small"
          allowClear
          placeholder="搜索标签"
          value={search}
          onChange={e => setSearch(e.target.value)}
          disabled={disabled}
        />
        <div className="tag-picker-menu-list">
          {clearLabel && (
            <button
              type="button"
              className={`tag-picker-menu-item${value === undefined || value === '' ? ' is-selected' : ''}`}
              disabled={disabled}
              onClick={() => {
                onChange?.(undefined)
                setOpen(false)
              }}
            >
              <span>{clearLabel}</span>
              {(value === undefined || value === '') && <CheckOutlined />}
            </button>
          )}
          {visible.map(opt => {
            const active = value === opt.value
            const dot = resolveColor(opt.color)
            return (
              <button
                type="button"
                key={String(opt.value)}
                className={`tag-picker-menu-item${active ? ' is-selected' : ''}`}
                disabled={disabled || opt.disabled}
                onClick={() => {
                  if (active && allowClear) onChange?.(undefined)
                  else onChange?.(opt.value)
                  setOpen(false)
                }}
              >
                <span className="tag-picker-menu-label">
                  {dot && <span className="tag-picker-dot" style={{ background: dot }} />}
                  <span>{opt.label}</span>
                </span>
                {active && <CheckOutlined />}
              </button>
            )
          })}
          {!visible.length && <span className="tag-picker-empty">{emptyText}</span>}
        </div>
      </div>
    )
    return (
      <div className={`tag-picker${compact ? ' tag-picker-compact' : ''}`} role="group" aria-label={ariaLabel}>
        <div className="tag-picker-dropdown-bar">
          <Popover
            trigger="click"
            placement="bottomLeft"
            open={!disabled && open}
            onOpenChange={setOpen}
            content={content}
          >
            <button
              type="button"
              className={`tag-picker-trigger${selectedOption ? ' is-selected' : ''}`}
              disabled={disabled}
            >
              {selectedDot && <span className="tag-picker-dot" style={{ background: selectedDot }} />}
              <span>{selectedOption ? selectedOption.label : clearLabel || `${menuPlaceholder}（${options.length}）`}</span>
              <DownOutlined />
            </button>
          </Popover>
        </div>
        {allowCustom && (
          <Input
            value={selectedText}
            maxLength={maxLength}
            disabled={disabled}
            allowClear={allowClear}
            placeholder={customPlaceholder}
            onChange={e => onChange?.((e.target.value || '') as T)}
          />
        )}
      </div>
    )
  }

  return (
    <div className={`tag-picker${compact ? ' tag-picker-compact' : ''}`} role="group" aria-label={ariaLabel}>
      {showSearch && (
        <Input.Search
          size="small"
          allowClear
          className="tag-picker-search"
          placeholder="筛选标签"
          value={search}
          onChange={e => setSearch(e.target.value)}
          disabled={disabled}
        />
      )}
      <div className="tag-picker-list">
        {clearLabel && (
          <button
            type="button"
            className={`tag-picker-btn${value === undefined || value === '' ? ' is-selected' : ''}`}
            disabled={disabled}
            onClick={() => onChange?.(undefined)}
          >
            {clearLabel}
          </button>
        )}
        {visible.map(opt => {
          const active = value === opt.value
          const dot = resolveColor(opt.color)
          return (
            <button
              type="button"
              key={String(opt.value)}
              className={`tag-picker-btn${active ? ' is-selected' : ''}`}
              disabled={disabled || opt.disabled}
              aria-pressed={active}
              onClick={() => {
                if (active && allowClear) onChange?.(undefined)
                else onChange?.(opt.value)
              }}
            >
              {dot && <span className="tag-picker-dot" style={{ background: dot }} />}
              <span>{opt.label}</span>
            </button>
          )
        })}
        {!visible.length && !clearLabel && !allowCustom && <span className="tag-picker-empty">{emptyText}</span>}
      </div>
      {allowCustom && (
        <Input
          value={selectedText}
          maxLength={maxLength}
          disabled={disabled}
          allowClear={allowClear}
          placeholder={customPlaceholder}
          onChange={e => onChange?.((e.target.value || '') as T)}
        />
      )}
    </div>
  )
}

export function MultiTagPicker<T extends string | number = string>({
  options,
  value = [],
  onChange,
  allowCustom = false,
  customPlaceholder = '输入自定义标签后按回车添加',
  maxLength = 40,
  showSelectAll = false,
  disabled = false,
  emptyText = '暂无可选项',
  compact = false,
  collapseThreshold = 8,
  menuPlaceholder = '展开选择',
  'aria-label': ariaLabel,
}: {
  options: TagOption<T>[]
  value?: T[]
  onChange?: (value: T[]) => void
  allowCustom?: boolean
  customPlaceholder?: string
  maxLength?: number
  showSelectAll?: boolean
  disabled?: boolean
  emptyText?: ReactNode
  compact?: boolean
  collapseThreshold?: number
  menuPlaceholder?: string
  'aria-label'?: string
}) {
  const [draft, setDraft] = useState('')
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState(false)
  const selected = Array.isArray(value) ? value : []
  const mergedOptions = useMemo(() => {
    const existing = new Set(options.map(opt => opt.value))
    const extras: TagOption<T>[] = selected
      .filter(v => !existing.has(v))
      .map(v => ({ label: String(v), value: v }))
    return [...options, ...extras]
  }, [options, selected])

  const useDropdown = mergedOptions.length > collapseThreshold
  const showSearch = useDropdown || mergedOptions.length > 24
  const visible = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return mergedOptions
    return mergedOptions.filter(opt => opt.label.toLowerCase().includes(q))
  }, [mergedOptions, search])

  const selectable = mergedOptions.filter(opt => !opt.disabled).map(opt => opt.value)
  const allSelected = selectable.length > 0 && selectable.every(v => selected.includes(v))

  function toggle(item: T) {
    if (disabled) return
    if (selected.includes(item)) onChange?.(selected.filter(v => v !== item))
    else onChange?.([...selected, item])
  }

  function addCustom() {
    const text = draft.trim()
    if (!text || disabled) return
    const nextVal = text as T
    if (!selected.includes(nextVal)) onChange?.([...selected, nextVal])
    setDraft('')
  }

  const customInput = allowCustom && (
    <Space.Compact className="tag-picker-custom" size="small">
      <Input
        value={draft}
        maxLength={maxLength}
        disabled={disabled}
        placeholder={customPlaceholder}
        onChange={e => setDraft(e.target.value)}
        onPressEnter={e => {
          e.preventDefault()
          addCustom()
        }}
      />
      <Button size="small" icon={<PlusOutlined />} disabled={disabled || !draft.trim()} onClick={addCustom}>
        添加
      </Button>
    </Space.Compact>
  )

  if (useDropdown) {
    const previewItems = selected.slice(0, 4).map(v => mergedOptions.find(opt => opt.value === v) || { label: String(v), value: v })
    const overflow = Math.max(0, selected.length - previewItems.length)
    const menuContent = (
      <div className="tag-picker-menu">
        <div className="tag-picker-menu-head">
          <Input.Search
            size="small"
            allowClear
            placeholder="搜索标签"
            value={search}
            onChange={e => setSearch(e.target.value)}
            disabled={disabled}
          />
          {selectable.length > 1 && (
            <button
              type="button"
              className="tag-picker-action"
              disabled={disabled}
              onClick={() => onChange?.(allSelected ? [] : selectable)}
            >
              {allSelected ? '清空' : '全选'}
            </button>
          )}
        </div>
        <div className="tag-picker-menu-list">
          {visible.map(opt => {
            const active = selected.includes(opt.value)
            const dot = resolveColor(opt.color)
            return (
              <button
                type="button"
                key={String(opt.value)}
                className={`tag-picker-menu-item${active ? ' is-selected' : ''}`}
                disabled={disabled || opt.disabled}
                aria-pressed={active}
                onClick={() => toggle(opt.value)}
              >
                <span className="tag-picker-menu-label">
                  {dot && <span className="tag-picker-dot" style={{ background: dot }} />}
                  <span>{opt.label}</span>
                </span>
                {active && <CheckOutlined />}
              </button>
            )
          })}
          {!visible.length && <span className="tag-picker-empty">{emptyText}</span>}
        </div>
        {customInput}
      </div>
    )

    return (
      <div className={`tag-picker${compact ? ' tag-picker-compact' : ''}`} role="group" aria-label={ariaLabel}>
        <div className="tag-picker-dropdown-bar">
          {previewItems.map(item => (
            <Tag
              key={String(item.value)}
              color={item.color && item.color !== 'default' ? item.color : 'blue'}
              closable={!disabled}
              style={{ marginInlineEnd: 0 }}
              onClose={e => {
                e.preventDefault()
                toggle(item.value)
              }}
            >
              {item.label}
            </Tag>
          ))}
          {overflow > 0 && <Tag style={{ marginInlineEnd: 0 }}>+{overflow}</Tag>}
          <Popover
            trigger="click"
            placement="bottomLeft"
            open={!disabled && open}
            onOpenChange={setOpen}
            content={menuContent}
          >
            <button
              type="button"
              className={`tag-picker-trigger${selected.length ? ' is-selected' : ''}`}
              disabled={disabled}
            >
              <span>{selected.length ? `${menuPlaceholder}（${selected.length}/${mergedOptions.length}）` : `${menuPlaceholder}（共 ${mergedOptions.length} 项）`}</span>
              <DownOutlined />
            </button>
          </Popover>
        </div>
      </div>
    )
  }

  return (
    <div className={`tag-picker${compact ? ' tag-picker-compact' : ''}`} role="group" aria-label={ariaLabel}>
      {showSearch && (
        <Input.Search
          size="small"
          allowClear
          className="tag-picker-search"
          placeholder="筛选标签"
          value={search}
          onChange={e => setSearch(e.target.value)}
          disabled={disabled}
        />
      )}
      <div className="tag-picker-list">
        {visible.map(opt => {
          const active = selected.includes(opt.value)
          const dot = resolveColor(opt.color)
          return (
            <button
              type="button"
              key={String(opt.value)}
              className={`tag-picker-btn${active ? ' is-selected' : ''}`}
              disabled={disabled || opt.disabled}
              aria-pressed={active}
              onClick={() => toggle(opt.value)}
            >
              {dot && <span className="tag-picker-dot" style={{ background: dot }} />}
              <span>{opt.label}</span>
            </button>
          )
        })}
        {showSelectAll && selectable.length > 1 && (
          <button
            type="button"
            className="tag-picker-action"
            disabled={disabled}
            onClick={() => onChange?.(allSelected ? [] : selectable)}
          >
            {allSelected ? '清空' : '全选'}
          </button>
        )}
        {!visible.length && !allowCustom && <span className="tag-picker-empty">{emptyText}</span>}
      </div>
      {customInput}
    </div>
  )
}
