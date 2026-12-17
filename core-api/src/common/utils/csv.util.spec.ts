import { csvCell } from './csv.util';

describe('csvCell', () => {
  it('always double-quotes the value', () => {
    expect(csvCell('example.com')).toBe('"example.com"');
  });

  it('doubles embedded double quotes', () => {
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
  });

  it('keeps commas inside the quoted cell', () => {
    expect(csvCell('80,443')).toBe('"80,443"');
  });

  it.each(['=', '+', '-', '@', '\t', '\r'])(
    'prefixes a single quote when the value starts with %j',
    (lead) => {
      expect(csvCell(`${lead}SUM(A1)`)).toBe(`"'${lead}SUM(A1)"`.replace(/\r/g, ' '));
    },
  );

  it('neutralises a DDE style formula', () => {
    expect(csvCell('=cmd|\'/c calc\'!A1')).toBe('"\'=cmd|\'/c calc\'!A1"');
  });

  it('does not prefix values with a formula character in the middle', () => {
    expect(csvCell('a=b-c')).toBe('"a=b-c"');
  });

  it('replaces CRLF, CR and LF so a value cannot start a new row', () => {
    expect(csvCell('a\r\nb\rc\nd')).toBe('"a b c d"');
  });

  it('neutralises a formula that follows a line break inside the cell', () => {
    expect(csvCell('x\n=1+1')).toBe('"x =1+1"');
  });

  it('turns null and undefined into an empty quoted cell', () => {
    expect(csvCell(null)).toBe('""');
    expect(csvCell(undefined)).toBe('""');
  });

  it('stringifies numbers and booleans', () => {
    expect(csvCell(443)).toBe('"443"');
    expect(csvCell(false)).toBe('"false"');
  });

  it('does not treat a negative number as a formula', () => {
    expect(csvCell(-5)).toBe('"-5"');
  });
});
