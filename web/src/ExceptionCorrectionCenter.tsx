import { useEffect, useState } from 'react'
import { ArrowLeftOutlined, CheckSquareOutlined, FileSearchOutlined, ScanOutlined } from '@ant-design/icons'
import { Segmented, Space, Tag, Typography } from 'antd'
import { Button } from './Button'
import { Exceptions } from './Exceptions'
import PaperWorkbench, { type PaperWorkbenchProps } from './PaperWorkbench'
import { objectiveReviewPath, paperWorkbenchPath } from './examNavigation'
import './exception-correction-center.css'

export type CenterMode = 'workbench' | 'anomalies' | 'objective'

type Props = {
  initialMode: CenterMode
  initialProjectId?: string
  initialGroupId?: string
  initialSubmissionId?: string
  initialSheetKey?: string
  initialPageId?: string
  initialExceptionId?: string
  initialBatchId?: string
  initialView?: PaperWorkbenchProps['initialView']
  returnHash?: string
  onNavigate: (hash: string, replace?: boolean) => void
  onExit: (targetHash?: string) => void
}

export default function ExceptionCorrectionCenter({
  initialMode,
  initialProjectId,
  initialGroupId,
  initialSubmissionId,
  initialSheetKey,
  initialPageId,
  initialExceptionId,
  initialBatchId,
  initialView,
  returnHash,
  onNavigate,
  onExit,
}: Props) {
  const [mode, setMode] = useState<CenterMode>(initialMode)

  useEffect(() => {
    setMode(initialMode)
  }, [initialMode])

  function handleModeChange(next: CenterMode) {
    setMode(next)
    if (next === 'workbench') {
      const nextHash = paperWorkbenchPath({
        projectId: initialProjectId,
        groupId: initialGroupId,
        sheetKey: initialSheetKey,
        pageId: initialPageId,
        exceptionId: initialExceptionId,
        submissionId: initialSubmissionId,
        batchId: initialBatchId,
        view: initialView,
        returnHash,
      })
      onNavigate(nextHash, true)
    } else if (next === 'objective') {
      onNavigate(objectiveReviewPath(initialGroupId, initialSubmissionId), true)
    } else {
      const params = new URLSearchParams()
      if (initialGroupId) params.set('group', initialGroupId)
      onNavigate(params.size ? `#/exceptions?${params}` : '#/exceptions', true)
    }
  }

  return (
    <div className="ecc-shell" aria-label="异常与纠错工作台">
      <header className="ecc-header">
        <div className="ecc-header-left">
          <Button icon={<ArrowLeftOutlined />} onClick={() => onExit(returnHash)}>
            返回后台
          </Button>
          <div className="ecc-title-group">
            <span className="ecc-title">异常与纠错工作台</span>
            <Tag color="blue" style={{ marginInlineEnd: 0 }}>全屏工作区</Tag>
          </div>
        </div>

        <div className="ecc-header-center">
          <Segmented
            value={mode}
            onChange={v => handleModeChange(v as CenterMode)}
            options={[
              {
                value: 'workbench',
                label: (
                  <Space size={6}>
                    <ScanOutlined />
                    <span>答题卡纠错</span>
                  </Space>
                ),
              },
              {
                value: 'anomalies',
                label: (
                  <Space size={6}>
                    <FileSearchOutlined />
                    <span>异常核查队列</span>
                  </Space>
                ),
              },
              {
                value: 'objective',
                label: (
                  <Space size={6}>
                    <CheckSquareOutlined />
                    <span>客观题复核</span>
                  </Space>
                ),
              },
            ]}
          />
        </div>

        <div className="ecc-header-right">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            仅系统管理员可操作
          </Typography.Text>
        </div>
      </header>

      <div className="ecc-body">
        {mode === 'workbench' ? (
          <PaperWorkbench
            embedded
            initialProjectId={initialProjectId}
            initialGroupId={initialGroupId}
            initialSubmissionId={initialSubmissionId}
            initialSheetKey={initialSheetKey}
            initialPageId={initialPageId}
            initialExceptionId={initialExceptionId}
            initialBatchId={initialBatchId}
            initialView={initialView}
            returnHash={returnHash}
            onExit={onExit}
            onSyncUrl={next => {
              const nextHash = paperWorkbenchPath(next)
              if (window.location.hash !== nextHash) onNavigate(nextHash, true)
            }}
          />
        ) : (
          <div className="ecc-scroll-panel">
            <Exceptions
              initialTab={mode === 'objective' ? 'objective' : 'anomalies'}
              initialGroupId={initialGroupId}
              initialSubmissionId={initialSubmissionId}
              onTabChange={tab => handleModeChange(tab === 'objective' ? 'objective' : 'anomalies')}
            />
          </div>
        )}
      </div>
    </div>
  )
}
