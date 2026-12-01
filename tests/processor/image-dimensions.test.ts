import { describe, expect, it } from 'vitest';
import { imageDimensions } from '../../src/processor/image-dimensions.ts';
import { extractDocument } from '../../src/processor/extract.ts';

describe('stored image layout', () => {
  const jpeg = Uint8Array.from([0xff,0xd8,0xff,0xe0,0,4,0,0,0xff,0xc2,0,8,8,0x04,0xb0,0x06,0x40,0]);
  it('uses JPEG intrinsic dimensions to reserve the real screenshot shape when HTML omits dimensions', () => {
    const url='https://example.test/article';
    const document=extractDocument({submittedUrl:url,finalUrl:url,status:200,contentType:'text/html',rawBytes:null,rawHtml:'<article><h1>Review notes</h1><p>Useful review context.</p><img src="/review.jpg" alt="Review screenshot"></article>',text:null,media:[{id:'image-1',bytes:jpeg,contentType:'image/jpeg',caption:null,alt:'Review screenshot',sourceUrl:'https://example.test/review.jpg'}],capturedAt:'2026-12-01T00:00:00Z'});
    expect(document.blocks.find(block=>block.type==='image')).toMatchObject({width:1600,height:1200,objectKey:'image-1'});
  });
  it('reads PNG dimensions and safely declines truncated, oversized or malformed headers', () => {
    const png=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=','base64'));
    expect(imageDimensions(png)).toEqual({width:1,height:1});
    expect(imageDimensions(jpeg)).toEqual({width:1600,height:1200});
    for(let end=0;end<jpeg.length;end++)expect(imageDimensions(jpeg.slice(0,end))).toBeNull();
    const oversized=jpeg.slice();oversized[15]=0xff;oversized[16]=0xff;
    expect(imageDimensions(oversized)).toBeNull();
    expect(imageDimensions(Uint8Array.from([0xff,0xd8,0xff,0xe0,0xff,0xff]))).toBeNull();
  });
});
