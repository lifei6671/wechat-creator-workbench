# Markdown 属性导入与导出

“导出 Markdown”和“Markdown 和图片”中的 `article.md` 都在文件顶部写入 YAML frontmatter，格式参考 [Obsidian Properties](https://obsidian.md/help/properties)。文档标题保留在 `title` 属性中，并在元数据下方显示为一级标题。标题为空时直接输出正文。

```markdown
---
title: 文章标题
kind: article
status: draft
author: 作者
summary: 文章摘要
tags:
  - 写作
  - 技术
截止日期: 2026-12-07
相关项目:
  - 项目甲
  - 项目乙
customPropertyTypes:
  截止日期: date
  相关项目: tags
---
# 文章标题

## 正文章节

正文内容。
```

## 导入

通过“导入 Markdown”选择文件，或将 `.md`、`.markdown` 文件拖入工作台，都会读取顶部元数据，并将其恢复到内容属性中。元数据不会进入正文。每次导入创建一个新条目，放入所选目录；不会覆盖已有内容。

支持恢复标题、内容类型、状态、作者、摘要、标签、来源信息、发布日期、发布链接、多平台发布记录，以及文本、日期、标签三类自定义属性。来源保存在 `source` 中，多平台发布记录保存在 `publicationPlatforms` 中；日期时间字段 `publishedAt`、`source.originalPublishedAt`、`source.importedAt` 使用 Unix 毫秒时间戳。

自定义属性直接使用属性名作为 YAML 键。`customPropertyTypes` 保留 `text`、`date`、`tags` 类型，包括空日期，以及内容恰好是日期的文本。与内置字段同名的自定义属性存放在 `customProperties` 列表中，避免覆盖内置值。

导入其他工具生成的 frontmatter 时，无类型记录的自定义文本、`YYYY-MM-DD` 日期和文本列表会自动识别；数字、布尔值转为文本。自定义嵌套对象不支持，导入会报错。YAML 语法错误、重复字段和不符合属性类型的值也会报错。

元数据中有 `title` 时，重新导入会将紧跟元数据的同名文档标题识别为标题，保留正文中的其他标题。没有 `title` 时，使用正文开头的一级标题，其次使用文件名。没有 frontmatter 的 Markdown 和 TXT 保持原有导入规则。

## 图片与工作区信息

普通 Markdown 导出保留图床公开链接，并将本地正文图片导出到旁边的 `assets` 目录。“Markdown 和图片”继续将正文图片打包到压缩包内；解压后选择 `article.md` 导入即可恢复相对路径图片。

所在目录以导入时选择的位置为准。封面素材、排版主题、公众号推荐配置、创建时间、版本历史和工作区内部关联不通过 frontmatter 恢复。
