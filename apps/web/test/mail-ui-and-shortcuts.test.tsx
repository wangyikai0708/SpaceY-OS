// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SafeHtmlViewer } from '@/components/mail/safe-html-viewer';
import { TiptapComposer } from '@/components/mail/tiptap-composer';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { DEFAULT_APPEARANCE_CONFIG, type MailboxSummary } from '@/lib/contracts';
import {
  applySignatureToHtml,
  buildSenderIdentityOptions,
  resolveReplyIdentity,
} from '@/lib/mail/composer-helpers';
import { createMailShortcutDispatcher } from '@/lib/shortcuts/mail-shortcuts';

// Ensure matchMedia exists in jsdom for ThemeProvider
if (typeof window !== 'undefined' && !window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

afterEach(() => {
  cleanup();
});

const SAMPLE_MAILBOXES: MailboxSummary[] = [
  {
    id: 'mbx-a',
    address: 'hi@branda.com',
    localPart: 'hi',
    domainId: 'dom-a',
    domainName: 'branda.com',
    badgeColor: 'violet',
    displayName: 'Brand A Team',
    unreadCount: 2,
    status: 'active',
    aliases: ['hello@branda.com', 'press@branda.com'],
    sendingEnabled: true,
    canSend: true,
    dnsHealth: 'green',
    defaultSignatureHtml: '<p>Best regards,<br/>Brand A Team</p>',
  },
  {
    id: 'mbx-b',
    address: 'support@brandb.com',
    localPart: 'support',
    domainId: 'dom-b',
    domainName: 'brandb.com',
    badgeColor: 'sky',
    displayName: 'Brand B Support',
    unreadCount: 1,
    status: 'active',
    aliases: [],
    sendingEnabled: false,
    canSend: true,
    dnsHealth: 'red',
    defaultSignatureHtml: '<p>Brand B Support Desk</p>',
  },
];

describe('Composer From Auto-Matching & Signature Swapping', () => {
  it('auto-matches exact alias or primary address from deliveredTo when replying', () => {
    const matchedAlias = resolveReplyIdentity(SAMPLE_MAILBOXES, {
      deliveredTo: 'hello@branda.com',
      to: [{ address: 'hello@branda.com' }],
      mailboxId: 'mbx-a',
      mailboxAddress: 'hi@branda.com',
    });
    expect(matchedAlias?.address).toBe('hello@branda.com');
    expect(matchedAlias?.isAlias).toBe(true);
    expect(matchedAlias?.mailboxId).toBe('mbx-a');

    const matchedPrimary = resolveReplyIdentity(SAMPLE_MAILBOXES, {
      deliveredTo: 'support@brandb.com',
      to: [{ address: 'support@brandb.com' }],
      mailboxId: 'mbx-b',
      mailboxAddress: 'support@brandb.com',
    });
    expect(matchedPrimary?.address).toBe('support@brandb.com');
    expect(matchedPrimary?.isAlias).toBe(false);
  });

  it('swaps signature block cleanly without losing user email body', () => {
    const initial = applySignatureToHtml('<p>Hi Alice,</p>', '<p>Brand A Sig</p>');
    expect(initial).toContain('<p>Hi Alice,</p>');
    expect(initial).toContain('Brand A Sig');

    const swapped = applySignatureToHtml(initial, '<p>Brand B Sig</p>');
    expect(swapped).toContain('<p>Hi Alice,</p>');
    expect(swapped).not.toContain('Brand A Sig');
    expect(swapped).toContain('Brand B Sig');
  });
});

describe('SafeHtmlViewer Sandboxed Iframe & Remote Image Controls', () => {
  it('renders DOMPurify-cleaned HTML inside a strict sandboxed iframe and wires remote-image toggles', () => {
    const onLoadOnce = vi.fn();
    const onTrustSender = vi.fn();

    render(
      <ThemeProvider initialAppearance={DEFAULT_APPEARANCE_CONFIG}>
        <SafeHtmlViewer
          sanitizedHtml='<p>Safe Body</p><script>alert(1)</script><img src="https://tracker.io/px.gif" />'
          plainText="Safe Body"
          blockedRemoteImageCount={1}
          senderTrustedForImages={false}
          remoteImagesLoadedOnce={false}
          senderAddress="alice@client.io"
          onLoadRemoteImagesOnce={onLoadOnce}
          onTrustSender={onTrustSender}
        />
      </ThemeProvider>,
    );

    const banner = screen.getByTestId('remote-image-banner');
    expect(banner.textContent).toContain('已拦截');
    expect(banner.textContent).toContain('1');

    const iframe = screen.getByTestId('safe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-popups allow-popups-to-escape-sandbox');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(iframe.getAttribute('srcdoc')).toContain('Safe Body');
    expect(iframe.getAttribute('srcdoc')).not.toContain('<script>');
    expect(iframe.getAttribute('srcdoc')).not.toContain('https://tracker.io/px.gif');

    fireEvent.click(screen.getByText('仅本次显示图片'));
    expect(onLoadOnce).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText(/始终信任 alice@client.io/));
    expect(onTrustSender).toHaveBeenCalledTimes(1);
  });

  it('renders a compact attachment-only notice instead of a blank iframe when email has no body', () => {
    render(
      <ThemeProvider initialAppearance={DEFAULT_APPEARANCE_CONFIG}>
        <SafeHtmlViewer
          sanitizedHtml=""
          plainText=""
          blockedRemoteImageCount={0}
          senderTrustedForImages={false}
          remoteImagesLoadedOnce={false}
          senderAddress="noreply@example.com"
          attachmentCount={1}
          onLoadRemoteImagesOnce={vi.fn()}
          onTrustSender={vi.fn()}
        />
      </ThemeProvider>,
    );

    const notice = screen.getByTestId('empty-body-notice');
    expect(notice.textContent).toContain('此邮件无正文内容，仅包含 1 个附件');
    expect(screen.queryByTestId('safe-email-iframe')).toBeNull();
  });

  it('shows an explicit image-only hint when remote images are blocked and no visible text exists', () => {
    render(
      <ThemeProvider initialAppearance={DEFAULT_APPEARANCE_CONFIG}>
        <SafeHtmlViewer
          sanitizedHtml='<img data-spacey-blocked-img="1" alt="已拦截外链图片" />'
          plainText=""
          blockedRemoteImageCount={1}
          senderTrustedForImages={false}
          remoteImagesLoadedOnce={false}
          senderAddress="promo@example.com"
          onLoadRemoteImagesOnce={vi.fn()}
          onTrustSender={vi.fn()}
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('remote-image-banner')).toBeTruthy();
    expect(screen.getByTestId('image-only-blocked-notice').textContent).toContain('仅包含外链图片');
    const iframe = screen.getByTestId('safe-email-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('srcdoc')).toContain('data-spacey-blocked-img="1"');
  });
});

describe('TiptapComposer UI Interactions & DNS Sending Lock', () => {
  it('pre-selects matched From identity, switches to DNS-locked domain, and disables Send button', () => {
    const options = buildSenderIdentityOptions(SAMPLE_MAILBOXES);
    const aliasOpt = options.find((o) => o.address === 'hello@branda.com')!;
    const dnsRedOpt = options.find((o) => o.address === 'support@brandb.com')!;

    render(
      <ThemeProvider initialAppearance={DEFAULT_APPEARANCE_CONFIG}>
        <TiptapComposer
          open
          mailboxes={SAMPLE_MAILBOXES}
          initialDraft={{
            mode: 'reply',
            fromIdentityKey: aliasOpt.key,
            originalReplyDomain: 'branda.com',
            to: ['alice@client.io'],
            cc: [],
            bcc: [],
            subject: 'Re: Visual spec',
            initialBodyHtml: '<p>Thanks!</p>',
          }}
          onClose={vi.fn()}
          onSent={vi.fn()}
        />
      </ThemeProvider>,
    );

    const select = screen.getByTestId('composer-from-select') as HTMLSelectElement;
    expect(select.value).toBe(aliasOpt.key);

    const sendBtn = screen.getByRole('button', { name: /发送邮件/ }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    // Switch From identity to DNS-red domain -> DNS lock banner appears & Send button disables
    fireEvent.change(select, { target: { value: dnsRedOpt.key } });
    expect(screen.getByTestId('dns-lock-banner').textContent).toContain('brandb.com');
    expect(sendBtn.disabled).toBe(true);
  });
});

describe('Keyboard Shortcut Dispatcher & Input Focus Suppression', () => {
  it('fires mail shortcuts normally, supports g+u / g+d chords, and suppresses inside inputs/Tiptap', () => {
    const onCompose = vi.fn();
    const onNextMail = vi.fn();
    const onGoUnified = vi.fn();
    const onOpenCommandPalette = vi.fn();

    const dispatcher = createMailShortcutDispatcher({
      onCompose,
      onNextMail,
      onGoUnified,
      onOpenCommandPalette,
    });

    const mkEvent = (key: string, overrides?: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; target: EventTarget | null }>) => ({
      key,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      target: document.body,
      preventDefault: vi.fn(),
      ...overrides,
    });

    dispatcher.handleKeyDown(mkEvent('c'));
    expect(onCompose).toHaveBeenCalledTimes(1);

    dispatcher.handleKeyDown(mkEvent('j'));
    expect(onNextMail).toHaveBeenCalledTimes(1);

    dispatcher.handleKeyDown(mkEvent('g'));
    dispatcher.handleKeyDown(mkEvent('u'));
    expect(onGoUnified).toHaveBeenCalledTimes(1);

    // Suppressed when typing inside <input> or Tiptap contenteditable element
    const inputEl = document.createElement('input');
    dispatcher.handleKeyDown(mkEvent('c', { target: inputEl }));
    expect(onCompose).toHaveBeenCalledTimes(1);

    const tiptapEl = document.createElement('div');
    tiptapEl.setAttribute('contenteditable', 'true');
    dispatcher.handleKeyDown(mkEvent('j', { target: tiptapEl }));
    expect(onNextMail).toHaveBeenCalledTimes(1);

    // Cmd/Ctrl + K still works even when input is focused
    dispatcher.handleKeyDown(mkEvent('k', { ctrlKey: true, target: inputEl }));
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
  });
});
