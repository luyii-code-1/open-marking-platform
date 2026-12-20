import { useEffect, useState } from 'react'
import { Modal, Typography } from 'antd'
import { ExclamationCircleOutlined } from '@ant-design/icons'
import './unpublished-results-notice.css'

export function UnpublishedResultsNotice({
  incomplete,
  title = '当前成绩尚未正式发布',
  description = '当前范围包含尚未发布的成绩，总分与排名可能随阅卷进度继续变化，请以正式发布后的成绩为准。',
}: {
  incomplete: boolean
  title?: string
  description?: string
}) {
  const [acknowledged, setAcknowledged] = useState(false)
  useEffect(() => {
    if (!incomplete) setAcknowledged(false)
  }, [incomplete])
  return <Modal
    open={incomplete && !acknowledged}
    wrapClassName="unpublished-results-notice"
    title={title}
    closeIcon={false}
    keyboard={false}
    maskClosable={false}
    cancelButtonProps={{ style: { display: 'none' } }}
    okText="我已知晓，确认查看"
    onOk={() => setAcknowledged(true)}
  >
    <ExclamationCircleOutlined aria-hidden="true" className="unpublished-results-icon" />
    <Typography.Paragraph>{description}</Typography.Paragraph>
  </Modal>
}
