import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { assertSameOrigin, fail, handleRouteError, ok } from '@/lib/server/http';
import { uploadMailAttachment } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await requireActiveSession(req);

    const formData = await req.formData();
    const file = formData.get('file');
    const mailboxId = String(formData.get('mailboxId') ?? '').trim();
    const existingTotalBytesRaw = Number(formData.get('existingTotalBytes') ?? '0');
    const inline =
      formData.get('inline') === '1' || formData.get('inline') === 'true';

    if (!mailboxId) {
      return fail(400, 'VALIDATION_ERROR', '上传附件必须指定归属邮箱 mailboxId');
    }
    if (!(file instanceof File)) {
      return fail(400, 'VALIDATION_ERROR', '请选择需要上传的附件文件');
    }

    const arrayBuffer = await file.arrayBuffer();
    const uploaded = await uploadMailAttachment(session.user.id, {
      mailboxId,
      filename: file.name || 'attachment.bin',
      mimeType: file.type || 'application/octet-stream',
      data: new Uint8Array(arrayBuffer),
      existingTotalBytes: Number.isFinite(existingTotalBytesRaw) ? existingTotalBytesRaw : 0,
      inline,
    });

    return ok(uploaded, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
