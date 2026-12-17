import { Eye, EyeOff, Wrench } from 'lucide-react';
import { useState } from 'react';
import { ignoreIssue, unignoreIssue, type Issue } from '../analysis/lint';
import { useStore } from '../store/store';

/**
 * One health issue. Its fix hides behind a wrench: the first click shows what it will do, the second applies it.
 * Warnings and hints can be ignored (errors can't: the SQL would fail); an ignored one offers to show it again.
 */
export function IssueRow({ issue, dot, ignored, onClick }: { issue: Issue; dot?: boolean; ignored?: boolean; onClick?: () => void }) {
  const [armed, setArmed] = useState(false);
  const fix = ignored ? undefined : issue.fix;
  return (
    <div className="issue" onClick={onClick}>
      {dot && <span className={`sev sev-${issue.severity}`} />}
      <span className="grow">{issue.message}</span>
      {issue.severity !== 'error' && (
        <button
          className="icon-btn sm"
          title={ignored ? 'Stop ignoring' : 'Ignore: hide it from the counts and the copied issues'}
          onClick={(e) => {
            e.stopPropagation();
            useStore.getState().commit((d) => (ignored ? unignoreIssue(d, issue.subject) : ignoreIssue(d, issue.subject)));
          }}
        >
          {ignored ? <Eye size={13} /> : <EyeOff size={13} />}
        </button>
      )}
      {fix && (
        <button
          className={`icon-btn sm ${armed ? 'is-on' : ''}`}
          title={fix.label}
          onClick={(e) => {
            e.stopPropagation();
            setArmed(!armed);
          }}
        >
          <Wrench size={13} />
        </button>
      )}
      {fix && armed && (
        <button
          className={`btn sm issue-apply ${dot ? '' : 'no-dot'}`}
          onClick={(e) => {
            e.stopPropagation();
            setArmed(false);
            useStore.getState().commit((d) => fix.apply(d));
          }}
        >
          <Wrench size={12} /> {fix.label}
        </button>
      )}
    </div>
  );
}
