import { ReloadOutlined } from '@ant-design/icons'
import { Form, InputNumber, Select, Space, Switch, Typography } from 'antd'
import { Button } from './Button'
import type { PaperFontFamily, Template, TemplateTypography } from './api'
import { paperFonts } from './richTextFormat'
import { defaultRecommendedTypography, resolveTypography, typographyPatch } from './templateTypography'

const { Text } = Typography

const FONT_OPTIONS = paperFonts.map(f => ({ value: f.value as PaperFontFamily, label: f.label }))

export function TemplateLayoutPanel({
  value,
  disabled,
  statistics,
  onChange,
}: {
  value: Template
  disabled?: boolean
  statistics?: boolean
  onChange: (patch: Partial<Template>) => void
}) {
  const typo = resolveTypography(value)
  const syncNumberWithObjective =
    typo.subjective_number_font === typo.objective_number_font &&
    Math.abs(typo.subjective_number_size - typo.objective_number_size) < 0.01

  const updateTypo = (patch: Partial<TemplateTypography> & { leading?: number }) => {
    onChange(typographyPatch(value, patch))
  }

  return (
    <div className="editor-section">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          统一控制整张题卡的字体、字号、题号与安全留白，保存草稿与导出 PDF 同步生效。
        </Text>
        <Button
          size="small"
          icon={<ReloadOutlined />}
          disabled={disabled}
          onClick={() => {
            const baseSize = value.font_size ?? 13
            onChange({
              typography: defaultRecommendedTypography(baseSize),
              leading: Math.max(baseSize, 26),
            })
          }}
        >
          恢复推荐默认值
        </Button>
      </div>

      <Form layout="vertical" disabled={disabled}>
        <div className="editor-group">
          <div className="editor-group-title">题卡标题与副标题</div>
          <div className="editor-form-grid">
            <Form.Item label="题卡标题字体">
              <Select<PaperFontFamily>
                value={typo.title_font}
                options={FONT_OPTIONS}
                onChange={title_font => updateTypo({ title_font })}
              />
            </Form.Item>
            <Form.Item label="题卡标题字号（磅）">
              <InputNumber
                min={10}
                max={28}
                step={0.5}
                value={typo.title_size}
                onChange={v => v !== null && updateTypo({ title_size: v })}
              />
            </Form.Item>
            <Form.Item label="副标题字体">
              <Select<PaperFontFamily>
                value={typo.subtitle_font}
                options={FONT_OPTIONS}
                onChange={subtitle_font => updateTypo({ subtitle_font })}
              />
            </Form.Item>
            <Form.Item label="副标题字号（磅）">
              <InputNumber
                min={7}
                max={20}
                step={0.5}
                value={typo.subtitle_size}
                onChange={v => v !== null && updateTypo({ subtitle_size: v })}
              />
            </Form.Item>
          </div>
        </div>

        <div className="editor-group">
          <div className="editor-group-title">版面文字</div>
          <div className="editor-form-grid">
            <Form.Item label="版面文字默认字体">
              <Select<PaperFontFamily>
                value={typo.note_font}
                options={FONT_OPTIONS}
                onChange={note_font => updateTypo({ note_font })}
              />
            </Form.Item>
            <Form.Item label="版面文字默认字号（磅）">
              <InputNumber
                min={6}
                max={36}
                step={0.5}
                value={typo.note_size}
                onChange={v => v !== null && updateTypo({ note_size: v })}
              />
            </Form.Item>
          </div>
        </div>

        <div className="editor-group">
          <div className="editor-group-title">题号字体与大小</div>
          <div className="editor-form-grid">
            <Form.Item label="客观题题号字体">
              <Select<PaperFontFamily>
                value={typo.objective_number_font}
                options={FONT_OPTIONS}
                onChange={objective_number_font =>
                  updateTypo({
                    objective_number_font,
                    ...(syncNumberWithObjective ? { subjective_number_font: objective_number_font } : {}),
                  })
                }
              />
            </Form.Item>
            <Form.Item label="客观题题号大小（磅）">
              <InputNumber
                min={6}
                max={14}
                step={0.5}
                value={typo.objective_number_size}
                onChange={v =>
                  v !== null &&
                  updateTypo({
                    objective_number_size: v,
                    ...(syncNumberWithObjective ? { subjective_number_size: v } : {}),
                  })
                }
              />
            </Form.Item>
          </div>

          {!statistics && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <Text style={{ fontSize: 12 }}>主观题题号与客观题题号保持一致</Text>
                <Switch
                  size="small"
                  checked={syncNumberWithObjective}
                  onChange={checked => {
                    if (checked) {
                      updateTypo({
                        subjective_number_font: typo.objective_number_font,
                        subjective_number_size: typo.objective_number_size,
                      })
                    }
                  }}
                />
              </div>
              <div className="editor-form-grid">
                <Form.Item label="主观题题号字体">
                  <Select<PaperFontFamily>
                    value={typo.subjective_number_font}
                    options={FONT_OPTIONS}
                    onChange={subjective_number_font => updateTypo({ subjective_number_font })}
                  />
                </Form.Item>
                <Form.Item label="主观题题号大小（磅）" tooltip="推荐与客观题题号一致（8 磅）">
                  <InputNumber
                    min={6}
                    max={14}
                    step={0.5}
                    value={typo.subjective_number_size}
                    onChange={v => v !== null && updateTypo({ subjective_number_size: v })}
                  />
                </Form.Item>
              </div>
            </>
          )}
        </div>

        {!statistics && (
          <div className="editor-group">
            <div className="editor-group-title">主观题文字、行距与留白</div>
            <div className="editor-form-grid">
              <Form.Item label="主观题默认字体">
                <Select<PaperFontFamily>
                  value={typo.subjective_font}
                  options={FONT_OPTIONS}
                  onChange={subjective_font => updateTypo({ subjective_font })}
                />
              </Form.Item>
              <Form.Item label="主观题默认字号（磅）">
                <InputNumber
                  min={6}
                  max={36}
                  step={0.5}
                  value={typo.subjective_size}
                  onChange={v => v !== null && updateTypo({ subjective_size: v })}
                />
              </Form.Item>
              <Form.Item label="默认文字行距（磅）" tooltip="控制富文本与填空默认书写垂直空间">
                <InputNumber
                  min={typo.subjective_size}
                  max={72}
                  step={1}
                  value={typo.leading}
                  onChange={v => v !== null && updateTypo({ leading: v })}
                />
              </Form.Item>
              <Form.Item label="左右安全留白（毫米）" tooltip="避免横线与文字贴近答题框左右边线">
                <InputNumber
                  min={1.5}
                  max={12}
                  step={0.5}
                  value={typo.subjective_padding_x}
                  onChange={v => v !== null && updateTypo({ subjective_padding_x: v })}
                />
              </Form.Item>
            </div>
            <Space size={6} wrap>
              <Text type="secondary" style={{ fontSize: 11.5 }}>
                默认使用 Times New Roman（英文/数字）与宋体（中文）混排；答题横线线宽已减半并保持左右 {typo.subjective_padding_x}mm 安全缩进。
              </Text>
            </Space>
          </div>
        )}
      </Form>
    </div>
  )
}
