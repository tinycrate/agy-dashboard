import { describe, expect, it } from 'vitest';
import {
  estimateContentTokens,
  isDefaultMarkdownContextCategory,
  isDefaultMarkdownStep,
  prepareMarkdownContent,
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
});
