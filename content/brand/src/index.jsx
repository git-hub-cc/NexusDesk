import React from 'react';
import { Composition, registerRoot } from 'remotion';
import { Promo, promoFrames } from './promo.jsx';

function Root() {
  return (
    <Composition
      id="NexusDeskPromo"
      component={Promo}
      width={1920}
      height={1080}
      fps={30}
      durationInFrames={promoFrames}
    />
  );
}

registerRoot(Root);
