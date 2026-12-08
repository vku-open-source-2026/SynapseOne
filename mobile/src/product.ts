// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import type { Snapshot } from './public-data';

export const product = {
  name: 'SynapseOne',
  accent: '#0A65AC',
  description: 'Nền tảng dịch vụ Synapse',
  overview: 'Dịch vụ nền tảng',
  body: 'Một cổng API cho dữ liệu, IAM, lưu trữ đối tượng, hàng đợi và quy trình tự động.',
  section: 'Trạng thái dịch vụ',
  route: 'health',
  url: 'https://api.synapseone.space/ready',
  primaryLink: { label: 'Mở bảng điều khiển', url: 'https://cloud.synapseone.space' },
  links: [
    { label: 'Tài liệu API', url: 'https://cloud.synapseone.space/api-docs' },
    { label: 'Cổng thông tin SynapseOne', url: 'https://synapseone.space' },
  ],
  parse(value: unknown): Omit<Snapshot, 'updatedAt'> {
    const health = value as { criticalOk?: boolean; optionalDegraded?: boolean; upstreams?: Array<{ name?: string; ok?: boolean }> };
    if (typeof health?.criticalOk !== 'boolean' || !Array.isArray(health.upstreams)) {
      throw new Error('Phản hồi trạng thái không hợp lệ');
    }
    return {
      summary: !health.criticalOk ? 'Dịch vụ thiết yếu gặp sự cố'
        : health.optionalDegraded ? 'Một số dịch vụ gặp sự cố' : 'Dịch vụ thiết yếu hoạt động',
      entries: health.upstreams.slice(0, 30).flatMap((service) => service?.name && typeof service.ok === 'boolean'
        ? [{ id: service.name, title: service.name, detail: service.ok ? 'Hoạt động' : 'Không khả dụng' }] : []),
    };
  },
};
