import { elementColors, type NetworkElementType } from '@/lib/network-icon-utils';

export interface NetworkIconProps {
  size?: number;
  selected?: boolean;
  className?: string;
}

export function JunctionIcon({ size = 16, selected, className }: NetworkIconProps) {
  const { fill } = elementColors('junction', selected);
  const r = size / 2 - 1;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={className}>
      <circle cx={size / 2} cy={size / 2} r={r} fill={fill} />
    </svg>
  );
}

export function ReservoirIcon({ size = 16, selected, className }: NetworkIconProps) {
  const { fill, stroke } = elementColors('reservoir', selected);
  const h = size / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={className}>
      <polygon
        points={`${h},1 ${size - 1},${size - 1} 1,${size - 1}`}
        fill={fill} stroke={stroke} strokeWidth={2} strokeLinejoin="round"
      />
    </svg>
  );
}

export function TankIcon({ size = 16, selected, className }: NetworkIconProps) {
  const { fill, stroke } = elementColors('tank', selected);
  const w = size;
  const h = Math.round(size * 0.6);
  const midY = h / 2;
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className={className}>
      <rect x={1} y={1} width={w - 2} height={h - 2} rx={2} fill={fill} stroke={stroke} strokeWidth={2} />
      <line x1={3} y1={midY} x2={w - 3} y2={midY} stroke="rgba(255,255,255,0.6)" strokeWidth={1} />
    </svg>
  );
}

export function ValveIcon({ size = 16, selected, className }: NetworkIconProps) {
  const { fill: color } = elementColors('valve', selected);
  const h = size / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={className}>
      <path
        d={`M 1 1 L ${h} ${h} L 1 ${size - 1} Z M ${size - 1} 1 L ${h} ${h} L ${size - 1} ${size - 1} Z`}
        fill="none" stroke={color} strokeWidth={1.8}
        strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  );
}

export function PumpIcon({ size = 16, selected, className }: NetworkIconProps) {
  const { fill } = elementColors('pump', selected);
  const h = size / 2;
  const r = h - 1;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={className}>
      <circle cx={h} cy={h} r={r} fill={fill} stroke="#fff" strokeWidth={1.5} />
      <polygon points={`${h - 3},${h - 3} ${h + 4},${h} ${h - 3},${h + 3}`} fill="#fff" />
    </svg>
  );
}

export function PipeIcon({ size = 16, selected, className }: NetworkIconProps) {
  const { fill } = elementColors('pipe', selected);
  const midY = size / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={className}>
      <line x1={2} y1={midY} x2={size - 2} y2={midY} stroke={fill} strokeWidth={2} strokeLinecap="round" />
    </svg>
  );
}

export function NetworkElementIcon({
  type,
  ...props
}: NetworkIconProps & { type: NetworkElementType }) {
  switch (type) {
    case 'reservoir':
      return <ReservoirIcon {...props} />;
    case 'tank':
      return <TankIcon {...props} />;
    case 'pipe':
      return <PipeIcon {...props} />;
    case 'valve':
      return <ValveIcon {...props} />;
    case 'pump':
      return <PumpIcon {...props} />;
    default:
      return <JunctionIcon {...props} />;
  }
}
