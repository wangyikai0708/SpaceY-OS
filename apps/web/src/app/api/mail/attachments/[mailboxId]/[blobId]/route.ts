import { NextResponse, type NextRequest } from 'next/server';
import { sanitizeAttachmentFilename } from '@/lib/sanitize/mail-html';
import { requireActiveSession } from '@/lib/server/auth';
import { handleRouteError } from '@/lib/server/http';
import { downloadMailAttachment } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

const FORCE_OCTET_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
]);

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ mailboxId: string; blobId: string }> },
) {
  try {
    const session = await requireActiveSession(req);
    const { mailboxId, blobId } = await context.params;
    const sp = req.nextUrl.searchParams;

    const blob = await downloadMailAttachment(session.user.id, {
      mailboxId: decodeURIComponent(mailboxId),
      blobId: decodeURIComponent(blobId),
      filename: sp.get('filename') ?? undefined,
      mimeType: sp.get('type') ?? undefined,
    });

    const safeName = sanitizeAttachmentFilename(blob.filename);
    const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encodedUtf8 = encodeURIComponent(safeName);
    const rawMime = (blob.mimeType.split(';')[0] ?? 'application/octet-stream').trim().toLowerCase();
    const contentType = FORCE_OCTET_MIMES.has(rawMime) ? 'application/octet-stream' : blob.mimeType;

    const headers = new Headers({
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': 'sandbox',
    });
    if (blob.sizeBytes !== undefined && Number.isFinite(blob.sizeBytes)) {
      headers.set('Content-Length', String(blob.sizeBytes));
    }

    return new NextResponse(blob.stream, { status: 200, headers });
  } catch (err) {
    return handleRouteError(err);
  }
}
