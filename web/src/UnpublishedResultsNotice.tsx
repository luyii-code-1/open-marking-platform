import { useEffect, useState } from 'react'
import { Modal, Typography } from 'antd'
import { ExclamationCircleOutlined } from '@ant-design/icons'
import './unpublished-results-notice.css'

export function UnpublishedResultsNotice({ incomplete }: { incomplete: boolean }) {
  const [acknowledged, setAcknowledged] = useState(false)
  useEffect(() => {
    if (!incomplete) setAcknowledged(false)
  }, [incomplete])
  return <Modal
    open={incomplete && !acknowledged}
    wrapClassName="unpublished-results-notice"
    title="当前未完成批阅，成绩不完整"
    closeIcon={false}
    keyboard={false}
    maskClosable={false}
    cancelButtonProps={{ style: { display: 'none' } }}
    okText="我知道了，查看当前成绩"
    onOk={() => setAcknowledged(true)}
  >
    <ExclamationCircleOutlined aria-hidden="true" className="unpublished-results-icon" />
    <Typography.Paragraph>总分和排名可能随批阅进度变化，请以正式发布的成绩为准。</Typography.Paragraph>
  </Modal>
}
