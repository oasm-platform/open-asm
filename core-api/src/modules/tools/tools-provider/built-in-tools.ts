/* eslint-disable */

import { DataKind, JobPriority, ToolCategory } from '@/common/enums/enum';
import { TargetType } from '@/common/enums/enum';
import { Tool } from '../entities/tools.entity';
import { categorySpec } from '../tool-categories';

export const builtInTools: Tool[] = [
  {
    name: 'screenshot',
    categories: [
      categorySpec(ToolCategory.SCREENSHOT, [TargetType.DOMAIN, TargetType.IP, TargetType.CIDR], {
        inputs: [DataKind.WEB],
        produces: [],
      }),
    ],
    description: 'Take a screenshot of a website.',
    logoUrl: '/static/images/screenshot.png',
    parser: JSON.parse,
    version: '1.0.0',
    command: 'screenshot {{value}}',
    priority: JobPriority.MEDIUM,
  },
];
