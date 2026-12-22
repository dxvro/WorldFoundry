import type { DiagnosisAction, DiagnosisActionCode, DiagnosisCause, DiagnosisCode, DiagnosisParams } from './types.js';

export interface RuleInput {
  // prepared by text.ts: without log header, colours and indentation
  lines: readonly string[];
  // the crash report the server wrote in this run; empty without one
  report: readonly string[];
  phase: 'start' | 'running';
  port: number | null;
}

export interface Rule {
  // rules about the start do not look at a server that had been online
  phase?: 'start';
  find: (input: RuleInput) => DiagnosisCause[];
}

export const action = (code: DiagnosisActionCode, target: string | null = null): DiagnosisAction => ({ code, target });

export const cause = (code: DiagnosisCode, to: DiagnosisAction, params: DiagnosisParams = {}, confidence: DiagnosisCause['confidence'] = 'sure'): DiagnosisCause => ({
  code,
  params,
  confidence,
  action: to,
});

// A rule for one line that says everything. The last match counts: it is the closest to the end of the process.
export function lineRule(pattern: RegExp, toCause: (match: RegExpExecArray, input: RuleInput) => DiagnosisCause, phase?: 'start'): Rule {
  return {
    ...(phase === undefined ? {} : { phase }),
    find: (input) => {
      for (let index = input.lines.length - 1; index >= 0; index--) {
        const match = pattern.exec(input.lines[index] as string);
        if (match !== null) return [toCause(match, input)];
      }
      return [];
    },
  };
}
