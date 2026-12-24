import { AgentStatus } from '@originos/core/types';

interface StatusIndicatorProps {
  status: AgentStatus;
  isThinking?: boolean;
}

function getStatus(status: AgentStatus, isThinking?: boolean): [string, string] {
  if (isThinking) {
    return ['思考中', 'text-blue-700 dark:text-blue-300'];
  }
  switch (status) {
    case AgentStatus.RUNNING:
      return ['在线', 'text-green-700 dark:text-green-300'];
    case AgentStatus.IDLE:
      return ['空闲', 'text-gray-600 dark:text-gray-300'];
    case AgentStatus.ERROR:
      return ['错误', 'text-red-700 dark:text-red-300'];
    default:
      return ['离线', 'text-gray-500 dark:text-gray-400'];
  }
}

const StatusIndicator = ({ status, isThinking }: StatusIndicatorProps): JSX.Element => {
  const [label, color] = getStatus(status, isThinking);
  return (
    <span role="status" className={`inline-flex shrink-0 items-center gap-1 text-xs font-medium ${color}`}>
      <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full bg-current ${isThinking ? 'motion-safe:animate-pulse' : ''}`} />
      {label}
    </span>
  );
};

export default StatusIndicator;
