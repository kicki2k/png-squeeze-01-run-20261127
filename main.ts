// png-squeeze-01-run-20261127 - lossless PNG recompressor
// Reads each stored screenshot at /input/<id>/image.png and writes the same
// pixels as the smallest PNG it can build in one deterministic pass:
// it decodes to RGBA, drops to grayscale / palette / RGB encodings when the
// pixels allow them, picks PNG filters per row by minimum sum of absolute
// signed filtered bytes, and deflates at zlib level 9. No network, no clock,
// no randomness: two runs write identical bytes.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// --- PNG decode (8-bit, color types 0,2,3,4,6; non-interlaced) ---
const CRC_TABLE = (()=>{const t=new Int32Array(256);for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;t[n]=c}return t})();
function crc32(buf){let c=0xffffffff;for(let i=0;i<buf.length;i++)c=CRC_TABLE[(c^buf[i])&0xff]^(c>>>8);return (c^0xffffffff)>>>0}
function chunk(type, data){const len=Buffer.alloc(4);len.writeUInt32BE(data.length);const td=Buffer.concat([Buffer.from(type,'ascii'),data]);const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(td));return Buffer.concat([len,td,crc])}
function decodePNG(buf){
  let pos=8; let w,h,bitDepth,colorType; const idat=[]; let plte=null, trns=null;
  while(pos<buf.length){const len=buf.readUInt32BE(pos);const type=buf.toString('ascii',pos+4,pos+8);const data=buf.subarray(pos+8,pos+8+len);
    if(type==='IHDR'){w=data.readUInt32BE(0);h=data.readUInt32BE(4);bitDepth=data[8];colorType=data[9];}
    else if(type==='IDAT')idat.push(data); else if(type==='PLTE')plte=data; else if(type==='tRNS')trns=data;
    pos+=12+len; if(type==='IEND')break;}
  const ch={0:1,2:3,3:1,4:2,6:4}[colorType]; const raw=inflateSync(Buffer.concat(idat));
  const stride=w*ch; const out=Buffer.alloc(h*stride); let prev=Buffer.alloc(stride);
  for(let y=0;y<h;y++){const f=raw[y*(stride+1)];const row=raw.subarray(y*(stride+1)+1,(y+1)*(stride+1));const cur=out.subarray(y*stride,(y+1)*stride);
    for(let i=0;i<stride;i++){const a=i>=ch?cur[i-ch]:0,b=prev[i],c=i>=ch?prev[i-ch]:0;let v=row[i];
      if(f===1)v=(v+a)&255;else if(f===2)v=(v+b)&255;else if(f===3)v=(v+((a+b)>>1))&255;else if(f===4){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);v=(v+(pa<=pb&&pa<=pc?a:pb<=pc?b:c))&255;}
      cur[i]=v;}
    prev=cur;}
  // expand to RGBA
  const rgba=Buffer.alloc(w*h*4);
  for(let i=0;i<w*h;i++){
    if(colorType===6){rgba.set(out.subarray(i*4,i*4+4),i*4);}
    else if(colorType===2){rgba[i*4]=out[i*3];rgba[i*4+1]=out[i*3+1];rgba[i*4+2]=out[i*3+2];rgba[i*4+3]=255;}
    else if(colorType===0){const g=out[i];rgba[i*4]=g;rgba[i*4+1]=g;rgba[i*4+2]=g;rgba[i*4+3]=255;}
    else if(colorType===4){const g=out[i*2];rgba[i*4]=g;rgba[i*4+1]=g;rgba[i*4+2]=g;rgba[i*4+3]=out[i*2+1];}
    else if(colorType===3){const idx=out[i];rgba[i*4]=plte[idx*3];rgba[i*4+1]=plte[idx*3+1];rgba[i*4+2]=plte[idx*3+2];rgba[i*4+3]=trns&&idx<trns.length?trns[idx]:255;}
  }
  return {w,h,rgba};
}
function paeth(a,b,c){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);return pa<=pb&&pa<=pc?a:pb<=pc?b:c}
function filterRow(type,cur,prev,bpp){
  const out=Buffer.alloc(cur.length);
  for(let i=0;i<cur.length;i++){const a=i>=bpp?cur[i-bpp]:0,b=prev?prev[i]:0,c=prev&&i>=bpp?prev[i-bpp]:0;let p=0;
    if(type===1)p=a;else if(type===2)p=b;else if(type===3)p=(a+b)>>1;else if(type===4)p=paeth(a,b,c);
    out[i]=(cur[i]-p)&255;}
  return out;
}
function sadScore(filtered){let s=0;for(let i=0;i<filtered.length;i++){const v=filtered[i];s+=v<128?v:256-v;}return s}
function encodeFiltered(rowsData,w,h,bpp,choose){
  // rowsData: array of Buffers (raw rows)
  const parts=[];
  let prev=null;
  for(let y=0;y<h;y++){const cur=rowsData[y];let bestType=0,bestRow=cur,bestScore=Infinity;
    const tries=choose==='paeth'?[4]:choose==='none'?[0]:[0,1,2,3,4];
    for(const t of tries){const fr=t===0?cur:filterRow(t,cur,prev,bpp);const sc=t===0?sadScore(cur):sadScore(fr);if(sc<bestScore){bestScore=sc;bestType=t;bestRow=fr;}}
    parts.push(Buffer.from([bestType]),bestRow);prev=cur;}
  return Buffer.concat(parts);
}
function makePNG(w,h,colorType,filtered,extraChunks=[]){
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=colorType;
  const comp=deflateSync(filtered,{level:9});
  // split IDAT into 64KB chunks (no size effect, fine as one)
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),...extraChunks,chunk('IDAT',comp),chunk('IEND',Buffer.alloc(0))]);
}
export function compress(buf){
  const {w,h,rgba}=decodePNG(buf);
  const candidates=[];
  const rowsRGBA=[],rowsRGB=[],rowsGray=[];
  let alphaOpaque=true,gray=true; const colorMap=new Map();
  for(let y=0;y<h;y++){const r=rgba.subarray(y*w*4,(y+1)*w*4);rowsRGBA.push(r);
    const rgb=Buffer.alloc(w*3),gr=Buffer.alloc(w);
    for(let x=0;x<w;x++){const R=r[x*4],G=r[x*4+1],B=r[x*4+2],A=r[x*4+3];
      rgb[x*3]=R;rgb[x*3+1]=G;rgb[x*3+2]=B;gr[x]=R;
      if(A!==255)alphaOpaque=false; if(R!==G||G!==B)gray=false;
      const key=(R<<24)|(G<<16)|(B<<8)|A; if(colorMap.size<=256&&!colorMap.has(key))colorMap.set(key,colorMap.size);}
    rowsRGB.push(rgb);rowsGray.push(gr);}
  const tryAdd=(ct,rows,bpp,extra=[],mode='adaptive')=>{try{candidates.push(makePNG(w,h,ct,encodeFiltered(rows,w,h,bpp,mode),extra));}catch(e){}};
  if(gray&&alphaOpaque){tryAdd(0,rowsGray,1);}
  if(colorMap.size<=256){
    const palette=[...colorMap.keys()];
    const plte=Buffer.alloc(palette.length*3); const trnsArr=[];
    let needTrns=false;
    palette.forEach((key,i)=>{plte[i*3]=(key>>>24)&255;plte[i*3+1]=(key>>>16)&255;plte[i*3+2]=(key>>>8)&255;const A=key&255;trnsArr.push(A);if(A!==255)needTrns=true;});
    let lastTrns=trnsArr.length; while(lastTrns>0&&trnsArr[lastTrns-1]===255)lastTrns--;
    const rowsIdx=rowsRGBA.map(r=>{const o=Buffer.alloc(w);for(let x=0;x<w;x++){const key=(r[x*4]<<24)|(r[x*4+1]<<16)|(r[x*4+2]<<8)|r[x*4+3];o[x]=colorMap.get(key>>>0)??colorMap.get(key);}return o;});
    // note: key sign issues; rebuild with unsigned
    const extra=[chunk('PLTE',plte)]; if(needTrns)extra.push(chunk('tRNS',Buffer.from(trnsArr.slice(0,lastTrns))));
    tryAdd(3,rowsIdx,1,extra);
  }
  if(alphaOpaque){tryAdd(2,rowsRGB,3);}
  tryAdd(6,rowsRGBA,4);
  candidates.sort((a,b)=>a.length-b.length);
  return candidates[0];
}

// --- entry point: answer every instance in the input set ---
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const srcBuf = readFileSync(join(I, id, 'image.png'));
  const outBuf = compress(srcBuf);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), outBuf);
}
