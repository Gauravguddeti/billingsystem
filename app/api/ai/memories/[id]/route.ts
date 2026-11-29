import { NextRequest } from 'next/server';
import { isUuid, jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { deleteUserMemory } from '@/lib/ai/memory';

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { id } = await params;

    if (!isUuid(id)) {
      return jsonNoStore({ error: 'Invalid memory ID' }, 400);
    }

    const removed = await deleteUserMemory(authResult.user.id, { id });
    if (!removed) {
      return jsonNoStore({ error: 'Memory not found' }, 404);
    }

    return jsonNoStore({ ok: true, deletedId: id });
  } catch (error) {
    return serverErrorJson('DELETE /api/ai/memories/[id] error:', error);
  }
}
