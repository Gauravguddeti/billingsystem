import { NextRequest } from 'next/server';
import { NO_STORE_HEADERS, jsonNoStore, requireAuthUser } from '@/lib/api-auth';
import { AiStreamEvent, runAiConversationTurn } from '@/lib/ai/orchestrator';

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await req.json().catch(() => ({}))) as {
      conversation_id?: string | null;
      message?: string;
      active_route?: string;
    };

    const userMessage = typeof body.message === 'string' ? body.message.trim() : '';
    if (!userMessage) {
      return jsonNoStore({ error: 'Message is required' }, 400);
    }
    if (userMessage.length > 4000) {
      return jsonNoStore({ error: 'Message too long (max 4000 characters)' }, 400);
    }

    if (!process.env.GROQ_API_KEY) {
      return jsonNoStore({ error: 'AI service is not configured (missing GROQ_API_KEY)' }, 503);
    }

    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (ev: AiStreamEvent) => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(ev)}\n`));
          } catch {
            // Stream closed cleanly
          }
        };

        try {
          await runAiConversationTurn({
            userId: user.id,
            conversationId: body.conversation_id ?? null,
            userMessage,
            activeRoute: typeof body.active_route === 'string' ? body.active_route : '/',
            signal: req.signal,
            onEvent: send,
          });
        } catch (err) {
          console.error('POST /api/ai/chat stream error:', err);
          send({
            type: 'error',
            error:
              err instanceof Error && err.name === 'AbortError'
                ? 'Request cancelled'
                : 'AI assistant encountered an error. Please try again.',
          });
        } finally {
          try {
            controller.close();
          } catch {
            // Already closed
          }
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        ...NO_STORE_HEADERS,
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    console.error('POST /api/ai/chat error:', error);
    return jsonNoStore({ error: 'Internal server error' }, 500);
  }
}
