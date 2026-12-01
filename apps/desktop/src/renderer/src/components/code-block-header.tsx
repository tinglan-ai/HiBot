export function CodeBlockHeader({
  language,
  settled,
  copyLabel,
  onCopy,
}: {
  language: string;
  settled: boolean;
  copyLabel: string;
  onCopy: () => void;
}): React.JSX.Element {
  return (
    <div className="md-code__bar">
      <span className="md-code__lang">{language}</span>
      {settled ? (
        <button type="button" className="md-code__copy" onClick={onCopy}>
          {copyLabel}
        </button>
      ) : null}
    </div>
  );
}
