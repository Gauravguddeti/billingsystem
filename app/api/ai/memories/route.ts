import { NextRequest } from 'next/server';
import { jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { getActiveUserMemories, saveUserMemory } from '@/lib/ai/memory';
import { AiMemoryScope } from '@/lib/ai/types';

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const memories = await getActiveUserMemories(authResult.user.id);
    return jsonNoStore(memories);
  } catch (error) {
    return serverErrorJson('GET /api/ai/memories error:', error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;

    const body = (await req.json().catch(() => ({}))) as {
      scope?: string;
      memory_key?: string;
      memory_value?: string;
      structured_json?: Record<string, unknown>;
      ttl_days?: number;
    };

    const scope: AiMemoryScope = body.scope === 'short_term' ? 'short_term' : 'long_term';
    const saved = await saveUserMemory(authResult.user.id, {
      scope,
      memory_key: String(body.memory_key || ''),
      memory_value: String(body.memory_value || ''),
      structured_json:
        body.structured_json && typeof body.structured_json === 'object'
          ? body.structured_json
          : undefined,
      ttl_days: body.ttl_days !== undefined ? Number(body.ttl_days) : undefined,
      confidence: 'manual',
    });

    return jsonNoStore(saved, 201);
  } catch (error) {
    return serverErrorJson('POST /api/ai/memories error:', error);
  }
}
