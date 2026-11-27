import { EnhancedAutotaskToolHandler } from '../src/handlers/enhanced.tool.handler.js';
import type { Logger } from '../src/utils/logger.js';

const logger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
} as unknown as Logger;

function createHandler(): EnhancedAutotaskToolHandler {
  return new EnhancedAutotaskToolHandler({} as any, logger);
}

describe('EnhancedAutotaskToolHandler tenant context', () => {
  it('ignores impersonationResourceId for read-mode tenants', () => {
    const handler = createHandler();

    const tenantContext = (handler as any).extractTenantContext({
      tenant: {
        tenantId: 'tenant-1',
        username: 'api@example.com',
        secret: 'secret',
        integrationCode: 'code',
        mode: 'read',
        impersonationResourceId: '29683316'
      }
    });

    expect(tenantContext.mode).toBe('read');
    expect(tenantContext.impersonationResourceId).toBeUndefined();
  });

  it('preserves numeric impersonationResourceId for write-mode tenants', () => {
    const handler = createHandler();

    const tenantContext = (handler as any).extractTenantContext({
      tenant: {
        tenantId: 'tenant-1',
        username: 'api@example.com',
        secret: 'secret',
        integrationCode: 'code',
        mode: 'write',
        impersonationResourceId: '29683316'
      }
    });

    expect(tenantContext.mode).toBe('write');
    expect(tenantContext.impersonationResourceId).toBe(29683316);
  });

  it('accepts currentResourceId / currentUserEmail in read mode', () => {
    const handler = createHandler();

    const tenantContext = (handler as any).extractTenantContext({
      tenant: {
        tenantId: 'tenant-1',
        username: 'api@example.com',
        secret: 'secret',
        integrationCode: 'code',
        mode: 'read',
        currentResourceId: '29683316',
        currentUserEmail: '  jane@msp.com '
      }
    });

    expect(tenantContext.mode).toBe('read');
    expect(tenantContext.impersonationResourceId).toBeUndefined();
    expect(tenantContext.currentResourceId).toBe(29683316);
    expect(tenantContext.currentUserEmail).toBe('jane@msp.com');
  });

  it('drops invalid currentResourceId values', () => {
    const handler = createHandler();

    for (const bad of ['abc', 0, -4, 1.5, '']) {
      const tenantContext = (handler as any).extractTenantContext({
        tenant: { username: 'u', secret: 's', integrationCode: 'c', mode: 'read', currentResourceId: bad }
      });
      expect(tenantContext.currentResourceId).toBeUndefined();
    }
  });

  it('exposes get_my_work as a read-mode tool', async () => {
    const handler = createHandler();
    const tools = await handler.listTools({
      tenantId: 't',
      credentials: { username: 'u', secret: 's', integrationCode: 'c' },
      mode: 'read'
    });
    const tool = tools.find((t) => t.name === 'get_my_work');
    expect(tool).toBeDefined();
    expect(tool?.operationType).toBe('read');
    expect(Object.keys(tool!.inputSchema.properties)).toEqual(
      expect.arrayContaining(['resourceId', 'email', 'statusScope', 'startDate', 'endDate', '_tenant'])
    );
  });
});
