import { describe, expect, it } from 'vitest';
import {
  escapeUnknownXmlTags,
  estimateContentTokens,
  isDefaultMarkdownContextCategory,
  isDefaultMarkdownStep,
  parseUserInputEnvelope,
  prepareMarkdownContent,
  rewriteBrainImageSrc,
} from '../../../web/src/lib/markdownHelpers.js';

describe('markdownHelpers', () => {
  it('unwraps USER_INPUT wrappers and strips ADDITIONAL_METADATA while leaving other step types untouched', () => {
    const wrapped = [
      '<USER_REQUEST>',
      '# Hello',
      '',
      'Run the checks.',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current time is 2026-12-25T17:00:00Z.',
      '</ADDITIONAL_METADATA>',
      '',
    ].join('\n');

    expect(prepareMarkdownContent(wrapped, 'USER_INPUT')).toBe('# Hello\n\nRun the checks.');
    expect(prepareMarkdownContent(wrapped, 'user_input')).toBe('# Hello\n\nRun the checks.');

    const withContextSummary = '<CONTEXT_SUMMARY>\n## Summary\nDetails\n</CONTEXT_SUMMARY>\n';
    expect(prepareMarkdownContent(withContextSummary, 'USER_INPUT')).toBe('## Summary\nDetails');

    // Non-USER_INPUT types stay strictly verbatim
    expect(prepareMarkdownContent(wrapped, 'PLANNER_RESPONSE')).toBe(wrapped);
    expect(prepareMarkdownContent(wrapped, 'GENERIC')).toBe(wrapped);
    expect(prepareMarkdownContent('', 'USER_INPUT')).toBe('');
  });

  it('classifies default Markdown step types and Context Browser categories accurately', () => {
    expect(isDefaultMarkdownStep('PLANNER_RESPONSE')).toBe(true);
    expect(isDefaultMarkdownStep('CHECKPOINT')).toBe(true);
    expect(isDefaultMarkdownStep('USER_INPUT')).toBe(true);
    expect(isDefaultMarkdownStep('GENERIC')).toBe(false);
    expect(isDefaultMarkdownStep('SYSTEM_MESSAGE')).toBe(false);

    for (const cat of ['skills', 'checkpoint_summary', 'rules', 'assistant_text', 'user_input', 'thinking']) {
      expect(isDefaultMarkdownContextCategory(cat)).toBe(true);
    }
    for (const cat of ['tool_calls', 'tool_outputs', 'system_messages']) {
      expect(isDefaultMarkdownContextCategory(cat)).toBe(false);
    }
  });

  it('estimates content tokens as ceil-bounded round(chars/4) with minimum 1', () => {
    expect(estimateContentTokens('')).toBe(1);
    expect(estimateContentTokens('a')).toBe(1);
    expect(estimateContentTokens('abcd'.repeat(10))).toBe(10);
    expect(estimateContentTokens('abcd'.repeat(25) + 'ab')).toBe(26);
  });

  it('escapes unknown XML tags outside code blocks while keeping HTML tags and code spans intact', () => {
    const input = [
      'Mentioned <ADDITIONAL_METADATA> and </USER_REQUEST> in prose.',
      'Keep `<ADDITIONAL_METADATA>` in inline code and <strong>bold</strong> + <br> HTML.',
      '```xml',
      '<ADDITIONAL_METADATA>code fence</ADDITIONAL_METADATA>',
      '```',
    ].join('\n');
    const out = escapeUnknownXmlTags(input);
    expect(out).toContain('Mentioned &lt;ADDITIONAL_METADATA&gt; and &lt;/USER_REQUEST&gt; in prose.');
    expect(out).toContain('Keep `<ADDITIONAL_METADATA>` in inline code');
    expect(out).toContain('<strong>bold</strong> + <br> HTML.');
    expect(out).toContain('<ADDITIONAL_METADATA>code fence</ADDITIONAL_METADATA>');
  });

  it('parses USER_INPUT envelopes into pure body, quotes/mentions, images, and extra metadata blocks', () => {
    const raw = [
      '<USER_REQUEST>',
      '@[Quote] Look at <ADDITIONAL_METADATA> here.',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-27T11:11:40Z.',
      '',
      'The user has uploaded 1 image(s):',
      '- /home/agy/.gemini/brain/id/.user_uploaded/img.png',
      'You can embed this image in an artifact if you need the USER to review it.',
      '',
      'The user has mentioned some items in the form @[ITEM]. Here is extra information about the items that were mentioned by the user, in the order that they appear:',
      '',
      '@[Quote] is a [Text Block]:',
      'Quoted snippet line 1',
      '/squad is a [Slash Command]:',
      '<SKILL>Use squad skill.</SKILL>',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>',
      'Changed model to Gemini Neon (High).',
      '</USER_SETTINGS_CHANGE>',
    ].join('\n');

    const parsed = parseUserInputEnvelope(raw);
    expect(parsed.body).toBe('@[Quote] Look at <ADDITIONAL_METADATA> here.');
    expect(parsed.imagePaths).toEqual(['/home/agy/.gemini/brain/id/.user_uploaded/img.png']);
    expect(parsed.mentions).toEqual([
      { token: '@[Quote]', typeLabel: 'Text Block', isQuote: true, body: 'Quoted snippet line 1' },
      { token: '/squad', typeLabel: 'Skill', isQuote: false, body: 'Use squad skill.' },
    ]);
    expect(parsed.extraBlocks).toEqual([
      { tag: 'USER_SETTINGS_CHANGE', content: 'Changed model to Gemini Neon (High).' },
    ]);

    // Timestamp-only metadata yields zero extra UI blocks
    const plain = [
      '<USER_REQUEST>',
      'Hello!',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-27T11:16:19Z.',
      '</ADDITIONAL_METADATA>',
    ].join('\n');
    const parsedPlain = parseUserInputEnvelope(plain);
    expect(parsedPlain.body).toBe('Hello!');
    expect(parsedPlain.mentions).toEqual([]);
    expect(parsedPlain.imagePaths).toEqual([]);
    expect(parsedPlain.extraBlocks).toEqual([]);
  });

  it('rewrites embedded brain image sources safely and leaves external/invalid URLs untouched', () => {
    const cid = '11111111-2222-3333-4444-555555555555';
    expect(
      rewriteBrainImageSrc(`/home/agy/.gemini/antigravity-cli/brain/${cid}/shot.png`, '/agy'),
    ).toBe(`/agy/api/media?path=${encodeURIComponent(`${cid}/shot.png`)}`);
    expect(
      rewriteBrainImageSrc(`file:///home/agy/.gemini/antigravity-cli/brain/${cid}/.user_uploaded/pic.webp`, ''),
    ).toBe(`/api/media?path=${encodeURIComponent(`${cid}/.user_uploaded/pic.webp`)}`);
    expect(
      rewriteBrainImageSrc(`C:\\Users\\dev\\.gemini\\antigravity-cli\\brain\\${cid}\\win.JPG`, '/agy/'),
    ).toBe(`/agy/api/media?path=${encodeURIComponent(`${cid}/win.JPG`)}`);
    expect(
      rewriteBrainImageSrc(`file:///C:/Users/dev/.gemini/brain/${cid}/v1..v2.gif`, ''),
    ).toBe(`/api/media?path=${encodeURIComponent(`${cid}/v1..v2.gif`)}`);

    // Negative cases: external, already-rewritten, relative, non-image, query/hash bypass, traversal
    expect(rewriteBrainImageSrc('', '/agy')).toBeNull();
    expect(rewriteBrainImageSrc('https://example.com/a.png', '/agy')).toBeNull();
    expect(rewriteBrainImageSrc('http://example.com/a.png', '/agy')).toBeNull();
    expect(rewriteBrainImageSrc('data:image/png;base64,abc', '/agy')).toBeNull();
    expect(rewriteBrainImageSrc('blob:https://example.com/123', '/agy')).toBeNull();
    expect(rewriteBrainImageSrc(`/agy/api/media?path=${cid}%2Fshot.png`, '/agy')).toBeNull();
    expect(rewriteBrainImageSrc(`/api/media?path=${cid}%2Fshot.png`, '')).toBeNull();
    expect(rewriteBrainImageSrc('./foo.png', '/agy')).toBeNull();
    expect(rewriteBrainImageSrc(`/home/agy/.gemini/antigravity-cli/brain/${cid}/note.md`, '/agy')).toBeNull();
    expect(rewriteBrainImageSrc(`/home/agy/.gemini/antigravity-cli/brain/${cid}/shot.png?x=1`, '/agy')).toBeNull();
    expect(rewriteBrainImageSrc(`/home/agy/.gemini/antigravity-cli/brain/${cid}/shot.png#frag`, '/agy')).toBeNull();
    expect(rewriteBrainImageSrc(`/home/agy/.gemini/antigravity-cli/brain/${cid}/../other.png`, '/agy')).toBeNull();
    expect(rewriteBrainImageSrc(`file:///home/agy/.gemini/antigravity-cli/brain/${cid}/..\\other.png`, '/agy')).toBeNull();
  });
});
