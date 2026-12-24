import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppToaster, FeedbackHost } from '@/ui/primitives/feedback';
import type { PublicDevice, PublicTailscaleDeviceFeature } from '@/ui/data/types';

const mockApiPut = vi.fn();
const mockApiGet = vi.fn();
const mockApiPost = vi.fn();
const mockApiDel = vi.fn();
let mockFeature: PublicTailscaleDeviceFeature | null = null;

const DEVICE: PublicDevice = {
  id: 'd1',
  name: 'iphone',
  display_name: 'iPhone 16',
  base_patch: {},
  features: {},
  created_at: 1,
  updated_at: 1,
};

vi.mock('@/ui/data/api', async () => {
  const actual = await vi.importActual<typeof import('@/ui/data/api')>('@/ui/data/api');
  return {
    ...actual,
    api: {
      get: (...args: unknown[]) => mockApiGet(...args),
      put: (...args: unknown[]) => mockApiPut(...args),
      post: (...args: unknown[]) => mockApiPost(...args),
      del: (...args: unknown[]) => mockApiDel(...args),
    },
  };
});

vi.mock('@/ui/data/hooks', () => ({
  keys: {
    scoped: (profileId: string, name: string) => `p:${profileId}:${name}`,
  },
  refreshProfile: vi.fn(),
}));

vi.mock('@/ui/data/query', async () => {
  const actual = await vi.importActual<typeof import('@/ui/data/query')>('@/ui/data/query');
  return {
    ...actual,
    useQuery: (key: string | null) => {
      if (key?.includes('device-ts-instances')) {
        return {
          data: { instances: [], warnings: [] },
          isLoading: false,
          error: null,
          refetch: vi.fn(),
          mutate: vi.fn(),
        };
      }
      return {
        data: { feature: mockFeature, warnings: [] },
        isLoading: false,
        error: null,
        refetch: vi.fn(),
        mutate: vi.fn(),
      };
    },
  };
});

import { TailscaleCard } from '@/ui/features/devices/tailscale-card';

describe('TailscaleCard outputMode', () => {
  beforeEach(() => {
    mockFeature = null;
    mockApiGet.mockReset();
    mockApiPut.mockReset();
    mockApiPost.mockReset();
    mockApiDel.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('hides udp/nodeName/groupName, disables adding instances, and submits outputMode flclash-mesh', async () => {
    mockApiPut.mockResolvedValue({
      feature: {
        hostname: 'iphone',
        outputMode: 'flclash-mesh',
        hasAuthKey: false,
        acceptRoutes: true,
        udp: true,
        ephemeral: false,
        exitNodeAllowLanAccess: false,
        extraCidrs: [],
      },
      warnings: [],
    });

    render(
      <>
        <TailscaleCard profileId="p1" device={DEVICE} isTemplate={false} />
        <FeedbackHost />
        <AppToaster />
      </>,
    );

    fireEvent.click(screen.getByRole('button', { name: '启用 Tailscale' }));
    expect(screen.getByText('UDP 转发')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '高级设置' }));
    expect(screen.getByLabelText('节点名')).toBeTruthy();
    expect(screen.getByLabelText('策略组名')).toBeTruthy();

    const addInstanceBtn = screen.getByRole('button', { name: '新增实例' }) as HTMLButtonElement;
    expect(addInstanceBtn.disabled).toBe(false);

    fireEvent.click(screen.getByRole('radio', { name: 'FlClash Mesh' }));

    expect(screen.queryByText('UDP 转发')).toBeNull();
    expect(screen.getByText('接受子网路由')).toBeTruthy();
    expect(screen.getByText('临时节点')).toBeTruthy();
    expect(screen.getByText('出口节点下仍可访问局域网')).toBeTruthy();
    expect(screen.queryByLabelText('节点名')).toBeNull();
    expect(screen.queryByLabelText('策略组名')).toBeNull();
    expect(screen.getByLabelText('控制服务器')).toBeTruthy();
    expect(screen.getByLabelText('状态目录')).toBeTruthy();
    expect(addInstanceBtn.disabled).toBe(true);
    expect(screen.getByText(/无法新增附加实例/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '启用并保存' }));

    await waitFor(() =>
      expect(mockApiPut).toHaveBeenCalledWith(
        '/profiles/p1/devices/d1/features/tailscale',
        expect.objectContaining({
          hostname: 'iphone',
          outputMode: 'flclash-mesh',
        }),
      ),
    );
  });

  it('initializes from a stored flclash-mesh feature', () => {
    mockFeature = {
      hostname: 'stored-mesh',
      outputMode: 'flclash-mesh',
      hasAuthKey: false,
      acceptRoutes: true,
      udp: true,
      ephemeral: false,
      exitNodeAllowLanAccess: false,
      extraCidrs: [],
    };

    render(<TailscaleCard profileId="p1" device={DEVICE} isTemplate={false} />);

    expect(screen.queryByText('UDP 转发')).toBeNull();
    const addInstanceBtn = screen.getByRole('button', { name: '新增实例' }) as HTMLButtonElement;
    expect(addInstanceBtn.disabled).toBe(true);
  });

  it('keeps adding instances disabled when a saved flclash-mesh device is toggled to mihomo in an unsaved draft', () => {
    mockFeature = {
      hostname: 'stored-mesh',
      outputMode: 'flclash-mesh',
      hasAuthKey: false,
      acceptRoutes: true,
      udp: true,
      ephemeral: false,
      exitNodeAllowLanAccess: false,
      extraCidrs: [],
    };

    render(<TailscaleCard profileId="p1" device={DEVICE} isTemplate={false} />);

    const addInstanceBtn = screen.getByRole('button', { name: '新增实例' }) as HTMLButtonElement;
    expect(addInstanceBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: 'Mihomo' }));

    expect(screen.getByText('UDP 转发')).toBeTruthy();
    expect(addInstanceBtn.disabled).toBe(true);
    expect(screen.getByText(/请先保存切换为 Mihomo 后再新增附加实例/)).toBeTruthy();
  });
});
