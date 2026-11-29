import React from 'react';
import { ArrowRight } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

const TITLES = {
  'payment-types': 'Payment Types',
  loyalty: 'Loyalty',
  taxes: 'Taxes',
  'open-tickets': 'Open Tickets',
  'dining-options': 'Dining Options',
  features: 'Features',
};

export default function ModuleStatusPage({ module='features', title, back='/backoffice', backLabel='Return to Back Office' }) {
  const navigate = useNavigate();
  const heading = title || TITLES[module] || 'Module';
  return <div className="min-h-full bg-background p-4 md:p-6">
    <div className="mx-auto max-w-3xl">
      <div className="rounded-2xl border border-border bg-card p-6 shadow-sm md:p-8">
        <h1 className="text-2xl font-black text-foreground">{heading}</h1>
        <button type="button" onClick={()=>navigate(back)} className="mt-6 inline-flex h-11 items-center gap-2 rounded-xl bg-primary px-4 text-sm font-bold text-primary-foreground">{backLabel} <ArrowRight size={16}/></button>
      </div>
    </div>
  </div>;
}
