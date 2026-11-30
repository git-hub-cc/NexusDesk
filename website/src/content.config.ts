import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { glob } from 'astro/loaders';

const documents = defineCollection({
  loader: glob({ pattern: '**/*.md', base: '../docs' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    order: z.number().default(0),
    group: z
      .enum(['功能介绍', '使用指南', '开发与维护', '更新记录'])
      .optional(),
    featured: z.boolean().default(false),
    icon: z
      .enum([
        'code',
        'document',
        'music',
        'mic',
        'arrow',
        'grid',
        'folders',
        'tree',
        'browser',
        'chat',
        'phone',
        'terminal',
        'Tags',
        'Compass',
        'Music2',
        'CodexBrowserIcon',
      ])
      .default('document'),
    eyebrow: z.string().optional(),
    hero: z.string().optional(),
    heroAccent: z.string().optional(),
    primaryLabel: z.string().optional(),
    secondaryLabel: z.string().optional(),
    featuresTitle: z.string().optional(),
    featuresDescription: z.string().optional(),
    downloadTitle: z.string().optional(),
    downloadDescription: z.string().optional(),
    highlights: z
      .array(z.object({ label: z.string(), text: z.string() }))
      .optional(),
  }),
});

export const collections = { documents };
