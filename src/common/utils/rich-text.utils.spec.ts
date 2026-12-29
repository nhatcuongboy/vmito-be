import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { UpdateArticleDto } from '../../articles/dto/update-article.dto';
import { UpdateClassDto } from '../../classes/dto/update-class.dto';
import { UpdateClubDto } from '../../clubs/dto/update-club.dto';
import { CreateVenueRequestDto } from '../../venue-requests/dto/create-venue-request.dto';
import { CreateBulkVenueDto } from '../../venues/dto/create-bulk-venue.dto';
import { UpdateVenueDto } from '../../venues/dto/update-venue.dto';
import { sanitizeRichText } from './rich-text.utils';

describe('sanitizeRichText', () => {
  it.each([
    '<p>Hi</p><script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '<a href="java&#x0A;script:alert(1)">x</a>',
    '<svg onload=alert(1)>',
    '<iframe src="https://evil.example"></iframe>',
    '<img src="x" alt="a"onerror="alert(1)">',
    '<p style="background:url(javascript:alert(1))">x</p>',
    '<form action="https://evil.example"><input name="p"></form>',
    '<scr<script>ipt>alert(1)</scr</script>ipt>',
    '<img src=x onerror=alert(1)//',
  ])('neutralises %s', (html) => {
    const clean = sanitizeRichText(html);
    expect(clean).not.toMatch(
      /<(script|svg|iframe|form|input)|<[^>]*\son\w+\s*=|javascript:|script:/i
    );
  });

  it('drops classes that could restyle the page, keeps editor ones', () => {
    expect(sanitizeRichText('<div class="fixed inset-0">x</div>')).not.toMatch(
      /fixed|inset/
    );
    expect(
      sanitizeRichText('<pre><code class="language-js">x</code></pre>')
    ).toContain('class="language-js"');
  });

  it.each([
    '<h2>Tiêu đề</h2><p><strong>Đậm</strong> &amp; <em>nghiêng</em><br></p>',
    '<ul><li><p>Một</p></li></ul><blockquote><p>Hai</p></blockquote><hr>',
    '<p><a target="_blank" rel="noopener noreferrer nofollow" href="https://vmito.com/?a=1&amp;b=2">Vmito</a></p>',
    '<img src="https://res.cloudinary.com/x/a.jpg" alt="Sân">',
    '<table style="min-width: 75px;"><colgroup><col style="min-width: 25px;"></colgroup><tbody><tr><th colspan="1" rowspan="1"><p>A</p></th></tr></tbody></table>',
  ])('keeps editor output: %s', (html) => {
    const clean = sanitizeRichText(html);
    // Style values may lose their optional space and trailing semicolon
    const normalize = (value: string) =>
      value.replace(/: /g, ':').replace(/;"/g, '"');
    expect(normalize(clean)).toBe(normalize(html));
    expect(sanitizeRichText(clean)).toBe(clean);
  });

  it('leaves plain text alone', () => {
    expect(sanitizeRichText('Sân A & B\n5 > 3')).toBe('Sân A & B\n5 > 3');
  });
});

describe('DTOs with rich text', () => {
  const bad = '<p>ok</p><img src=x onerror=alert(1)>';

  it('clean the field on direct, partial and nested DTOs', () => {
    const values = [
      plainToInstance(UpdateVenueDto, { description: bad }).description,
      plainToInstance(UpdateClubDto, { description: bad }).description,
      plainToInstance(UpdateClassDto, { description: bad }).description,
      plainToInstance(UpdateArticleDto, { content: bad }).content,
      plainToInstance(CreateBulkVenueDto, { venues: [{ description: bad }] })
        .venues[0].description,
      plainToInstance(CreateVenueRequestDto, { payload: { description: bad } })
        .payload.description,
    ];
    for (const value of values) {
      expect(value).toContain('<p>ok</p>');
      expect(value).not.toContain('onerror');
    }
  });

  it('leave a missing or null field as it was', () => {
    expect(plainToInstance(UpdateVenueDto, {}).description).toBeUndefined();
    expect(
      plainToInstance(UpdateVenueDto, { description: null }).description
    ).toBeNull();
  });
});
