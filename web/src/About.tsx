import { bjtDateTime } from './beijingTime'
import {
  BookOutlined,
  BugOutlined,
  CloudDownloadOutlined,
  ExportOutlined,
  FileProtectOutlined,
  GithubOutlined,
} from '@ant-design/icons'
import { Card, Descriptions, Space, Tag, Typography } from 'antd'

const { Paragraph, Text, Title } = Typography

const REPO_URL = 'https://github.com/luyii-code-1/open-marking-platform'

const PROJECT_LINKS = [
  {
    key: 'repo',
    title: 'GitHub 源码仓库',
    desc: '查看完整源代码、提交历史与部署文档',
    href: REPO_URL,
    icon: <GithubOutlined />,
    tone: 'blue',
  },
  {
    key: 'releases',
    title: '版本发布与客户端下载',
    desc: '获取 Windows 扫描端安装包与服务端发布版本',
    href: `${REPO_URL}/releases`,
    icon: <CloudDownloadOutlined />,
    tone: 'teal',
  },
  {
    key: 'wiki',
    title: '项目使用说明（Wiki）',
    desc: '浏览考务配置、制卡排版与教师阅卷说明',
    href: `${REPO_URL}/wiki`,
    icon: <BookOutlined />,
    tone: 'violet',
  },
  {
    key: 'issues',
    title: '问题反馈（Issues）',
    desc: '提交 Bug 报告、改进建议或使用疑问',
    href: `${REPO_URL}/issues`,
    icon: <BugOutlined />,
    tone: 'amber',
  },
  {
    key: 'license',
    title: '开源许可协议（GPL-3.0）',
    desc: '查看 GNU General Public License v3.0 协议全文',
    href: `${REPO_URL}/blob/main/LICENSE`,
    icon: <FileProtectOutlined />,
    tone: 'slate',
  },
] as const

export function About() {
  const builtTime = __OMP_BUILD__.built_at ? bjtDateTime(__OMP_BUILD__.built_at, {}, 'milliseconds') : ''

  return (
    <div className="about-page">
      <Card className="about-hero-card">
        <div className="about-hero">
          <img src="/branding/omp-logo-square.svg" alt="Open Marking Platform" width={56} height={56} className="about-hero-logo" />
          <div className="about-hero-main">
            <div className="about-hero-title-row">
              <Title level={4} style={{ margin: 0 }}>
                Open Marking Platform · 开放阅卷平台
              </Title>
              <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                GPL-3.0-only
              </Tag>
            </div>
            <Paragraph type="secondary" style={{ margin: '6px 0 0' }}>
              一套开源的全流程网上阅卷系统，涵盖考务管理、答题卡设计排版、扫描与本地识读、在线评阅仲裁、成绩统计与赋分。时间统一显示为北京时间（BJT，UTC+8）。
            </Paragraph>
          </div>
        </div>
      </Card>

      <Card size="small" title="项目链接与资源">
        <div className="about-link-grid">
          {PROJECT_LINKS.map(item => (
            <a
              key={item.key}
              href={item.href}
              target="_blank"
              rel="noopener noreferrer"
              className={`about-link-card tone-${item.tone}`}
            >
              <span className="about-link-icon">{item.icon}</span>
              <span className="about-link-body">
                <strong>{item.title}</strong>
                <span>{item.desc}</span>
              </span>
              <ExportOutlined className="about-link-arrow" />
            </a>
          ))}
        </div>
      </Card>

      <div className="about-info-grid">
        <Card size="small" title="系统组成与技术栈">
          <Descriptions column={1} size="small" labelStyle={{ width: 112 }}>
            <Descriptions.Item label="Web 工作台">React 19 · TypeScript · Ant Design · Vite（支持 PWA 离线阅卷）</Descriptions.Item>
            <Descriptions.Item label="服务端架构">Python 3.13 · FastAPI · PostgreSQL 16 · Redis · Celery</Descriptions.Item>
            <Descriptions.Item label="扫描客户端">Windows .NET 10 · WPF · WebView2 · OpenCV / ZXing-C++ / NAPS2 SDK</Descriptions.Item>
            <Descriptions.Item label="内置排版字体">OMP Paper Sans（衍生自 Noto Sans SC，SIL Open Font License 1.1）</Descriptions.Item>
          </Descriptions>
        </Card>

        <Card size="small" title="版本与开源说明">
          <Descriptions column={1} size="small" labelStyle={{ width: 96 }}>
            <Descriptions.Item label="构建编号">
              <Text code>{__OMP_BUILD__.build_number}</Text>
            </Descriptions.Item>
            <Descriptions.Item label="提交标识">
              <Text code>{__OMP_BUILD__.commit}</Text>
            </Descriptions.Item>
            {builtTime && <Descriptions.Item label="构建时间">{builtTime}</Descriptions.Item>}
            <Descriptions.Item label="许可声明">
              <Space direction="vertical" size={4}>
                <Text type="secondary" style={{ fontSize: 12.5 }}>
                  本项目依据 GPL-3.0-only 协议开源。第三方组件保留各自著作权与许可，详见源码仓库中的 LICENSE 与 NOTICE.md。
                </Text>
              </Space>
            </Descriptions.Item>
          </Descriptions>
        </Card>
      </div>
    </div>
  )
}
