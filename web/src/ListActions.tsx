import type { ReactNode } from 'react'
import { Dropdown, type MenuProps } from 'antd'
import { MoreOutlined } from '@ant-design/icons'
import type { ButtonProps } from 'antd'
import { Button } from './Button'

export function ListActionGroup({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={['list-action-group', className].filter(Boolean).join(' ')}
      onClick={event => event.stopPropagation()}
    >
      {children}
    </div>
  )
}

export function ListActionButton({
  size = 'small',
  type = 'default',
  className,
  ...props
}: ButtonProps) {
  return (
    <Button
      size={size}
      type={type}
      className={['list-action-btn', className].filter(Boolean).join(' ')}
      {...props}
    />
  )
}

export function ListMoreMenu({
  items,
  ariaLabel = '更多操作',
  loading,
  disabled,
}: {
  items: MenuProps['items']
  ariaLabel?: string
  loading?: boolean
  disabled?: boolean
}) {
  return (
    <Dropdown menu={{ items }} trigger={['click']} disabled={disabled}>
      <ListActionButton
        icon={<MoreOutlined />}
        aria-label={ariaLabel}
        loading={loading}
        disabled={disabled}
      />
    </Dropdown>
  )
}
