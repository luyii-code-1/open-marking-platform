import { defineConfig } from 'vitepress';
import { teacherSections } from './navigation.mjs';

const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null;

export default defineConfig({
  lang: 'zh-CN',
  title: '阅卷系统使用说明',
  titleTemplate: ':title · 教师手册',
  description: '配有线上操作截图的教师手册：制作答题卡、录入答案、协作审核、阅卷、成绩与课堂讲评。',
  cleanUrls: true,
  lastUpdated: false,
  outDir: '../dist',
  head: [['link', { rel: 'icon', href: '/omp-logo.svg' }]],
  themeConfig: {
    logo: '/omp-logo.svg',
    siteTitle: '阅卷系统',
    nav: [
      { text: '使用说明', link: '/' },
      { text: '教师制卡', link: '/teacher/card-making', activeMatch: '^/teacher/card-' },
      { text: '阅卷与成绩', items: [
        { text: '阅卷操作', link: '/teacher/marking' },
        { text: '成绩与讲评', link: '/teacher/scores' }
      ] },
    ],
    sidebar: [
      { text: '使用说明', link: '/' },
      ...teacherSections.map(section => ({ ...section, collapsed: false }))
    ],
    search: {
      provider: 'local',
      options: {
        miniSearch: {
          options: {
            tokenize(text) {
              if (!segmenter) return text.match(/[\p{Script=Han}]|[\p{Letter}\p{Number}]+/gu) || [];
              return Array.from(segmenter.segment(text), part => part.isWordLike ? part.segment : '')
                .filter(Boolean);
            }
          }
        },
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: {
            displayDetails: '显示详细内容',
            resetButtonTitle: '清空搜索',
            backButtonTitle: '返回',
            noResultsText: '没有找到相关内容',
            footer: { selectText: '打开', navigateText: '切换', closeText: '关闭' }
          }
        }
      }
    },
    outline: { label: '本页目录', level: [2, 3] },
    docFooter: { prev: '上一篇', next: '下一篇' },
    lastUpdated: { text: '文档更新', formatOptions: { dateStyle: 'medium' } },
    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '文档目录',
    darkModeSwitchLabel: '外观',
    lightModeSwitchTitle: '切换为浅色',
    darkModeSwitchTitle: '切换为深色',
    notFound: {
      title: '没有找到这篇文档',
      quote: '从使用说明首页进入对应章节。',
      linkLabel: '打开使用说明',
      linkText: '打开使用说明'
    }
  },
  markdown: {
    config(md) {
      const renderImage = md.renderer.rules.image;
      md.renderer.rules.image = (tokens, index, options, env, renderer) => {
        tokens[index].attrSet('loading', 'lazy');
        tokens[index].attrSet('decoding', 'async');
        return renderImage(tokens, index, options, env, renderer);
      };
    }
  }
});
