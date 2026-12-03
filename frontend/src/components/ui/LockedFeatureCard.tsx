import React from 'react';
import { Lock } from 'lucide-react';
import { Button } from './Button';

interface LockedFeatureCardProps {
  title: string;
  description: string;
  onOpenPlans?: () => void;
}

export const LockedFeatureCard: React.FC<LockedFeatureCardProps> = ({
  title,
  description,
  onOpenPlans,
}) => {
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-8 max-w-xl mx-auto mt-8 text-center space-y-4">
      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-amber-200 bg-amber-50 text-amber-800 text-[11px] font-semibold">
        <Lock className="w-3.5 h-3.5" aria-hidden="true" />
        <span>Fitur Terkunci</span>
      </div>
      <div className="space-y-2">
        <h3 className="text-base font-semibold text-gray-900">{title}</h3>
        <p className="text-xs text-gray-500 leading-relaxed">{description}</p>
      </div>
      {onOpenPlans && (
        <div className="pt-2">
          <Button variant="primary" size="md" onClick={onOpenPlans}>
            Lihat &amp; Upgrade Paket Lisensi
          </Button>
        </div>
      )}
    </div>
  );
};
