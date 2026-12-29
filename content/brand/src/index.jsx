import React from 'react';
import {Composition, registerRoot} from 'remotion';
import {Promo} from './promo.jsx';
const Root=()=> <Composition id="NexusDeskPromo" component={Promo} durationInFrames={600} fps={30} width={1920} height={1080}/>;
registerRoot(Root);