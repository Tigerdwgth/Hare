let o=!1;const t=new Set;function s(){return o=!0,()=>{o=!1;const e=[...t];t.clear();for(const n of e)n()}}function a(e){o?t.add(e):e()}const l=e=>{t.delete(e)};export{l as f,s as h,a as o};
