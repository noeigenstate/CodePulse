import type { AmbientRedPlane, PluginCard } from '@codepulse/shared'
import { useEffect, useRef, useState } from 'react'
import { EINK_BMP_H, EINK_BMP_W, paintBwrToCanvas } from './studio/bwr-canvas'

function BitmapCanvas({ imageHex, red }: { imageHex: string; red?: AmbientRedPlane }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    if (ref.current) paintBwrToCanvas(ref.current, imageHex, red)
  }, [imageHex, red])
  return (
    <canvas
      ref={ref}
      width={EINK_BMP_W}
      height={EINK_BMP_H}
      className="epd-bmp"
      aria-label="384×208 三色位图预览"
    />
  )
}

/** High-fidelity 400x300 BWR e-ink preview supporting bitmaps, life layouts, checklists and text. */
function CardBody({ card }: { card: PluginCard }) {
  if (card.imageHex) {
    return (
      <div className="epd-bmp-layout">
        <div className="hd">
          <span>{card.source}</span>
          {card.red && <span>三色</span>}
        </div>
        <BitmapCanvas imageHex={card.imageHex} red={card.red} />
      </div>
    )
  }

  if (card.life) {
    const life = card.life
    if (life.kind === 'hn') {
      return (
        <>
          <div className="hd">
            <span>Hacker News</span>
            <span>{life.updated}</span>
          </div>
          <ol>
            {life.stories.map((s, i) => (
              <li key={i}>
                {s.title}
                <small>{`${s.points} 分 · ${s.comments} 评论 · ${s.site}`}</small>
              </li>
            ))}
          </ol>
        </>
      )
    }
    if (life.kind === 'concept') {
      return (
        <div className="epd-concept">
          <div className="hd">
            <span>{life.subject || card.source}</span>
            <span>{life.position}</span>
          </div>
          <div className="epd-term-row">
            <strong>{life.term}</strong>
            {life.english && <small>{life.english}</small>}
          </div>
          <p className="epd-def">{life.definition}</p>
          {life.example && <p className="epd-ex">{`例：${life.example}`}</p>}
          {life.question && <p className="epd-ask">{life.question}</p>}
        </div>
      )
    }
    if (life.kind === 'prompt') {
      return (
        <div className="epd-prompt">
          <div className="hd">
            <span>{card.source}</span>
            {life.tag && <span>{life.tag}</span>}
          </div>
          {life.lead && <p className="epd-lead">{life.lead}</p>}
          <div className="epd-bigq">
            {life.question.map((line, i) => (
              <div key={i}>{line}</div>
            ))}
          </div>
          {life.follow && <p className="epd-follow">{life.follow}</p>}
        </div>
      )
    }
    if (life.kind === 'news') {
      return (
        <>
          <div className="hd">
            <span>{card.source}</span>
            <span>{`${life.headlines.length} 条`}</span>
          </div>
          <ol className="epd-news">
            {life.headlines.map((h, i) => (
              <li key={i}>
                <span>{h.title}</span>
                {h.source && <small>{h.source}</small>}
              </li>
            ))}
          </ol>
        </>
      )
    }
    if (life.kind === 'weather') {
      return (
        <div className="epd-metric">
          <div className="hd">
            <span>{life.place || card.source}</span>
            <span>{life.condition}</span>
          </div>
          <div className="epd-hero">{`${life.low}° / ${life.high}°`}</div>
          <p>
            {[life.wind, life.humidity && `湿度 ${life.humidity}%`, life.air && `空气 ${life.air}`]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      )
    }
    if (life.kind === 'stock' || life.kind === 'gold') {
      return (
        <div className="epd-metric">
          <div className="hd">
            <span>{life.kind === 'stock' ? `${life.name || life.symbol}` : card.source}</span>
            <span>{life.percent || life.change}</span>
          </div>
          <div className="epd-hero">{life.hero}</div>
          <p>
            {[life.low && `低 ${life.low}`, life.high && `高 ${life.high}`, life.source]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
      )
    }
    if (life.kind === 'holiday') {
      return (
        <div className="epd-metric">
          <div className="hd">
            <span>{life.label || card.source}</span>
            <span>{`${life.year}`}</span>
          </div>
          <div className="epd-hero">{`${life.next.name} · ${life.next.days} 天`}</div>
          <p>{life.next.date}</p>
        </div>
      )
    }
    if (life.kind === 'tool') {
      return (
        <div className="epd-concept">
          <div className="hd">
            <span>{life.name}</span>
            <span>{life.date}</span>
          </div>
          <div className="epd-term-row">
            <strong>{life.title}</strong>
          </div>
          {life.command && <p className="epd-ex">{life.command}</p>}
          {life.summary && <p className="epd-def">{life.summary}</p>}
        </div>
      )
    }
  }

  return (
    <>
      <div className="hd">
        <span>{card.source}</span>
      </div>
      {card.items ? (
        <ol className="epd-items">
          {card.items.map((item, i) => (
            <li key={i} className={item.overdue ? 'late' : undefined}>
              <span>{item.title}</span>
              {item.meta && <small>{item.meta}</small>}
            </li>
          ))}
        </ol>
      ) : (
        <p className="epd-body">{card.text}</p>
      )}
    </>
  )
}

export function EpdPreview({
  cards,
  error,
  label,
  caption = '400×300 黑白红墨水屏实时预览，最终像素以设备固件渲染为准。',
}: {
  cards?: PluginCard[]
  error: string
  label: string
  caption?: string
}) {
  const [index, setIndex] = useState(0)
  const total = cards?.length ?? 0
  const safeIndex = total > 0 ? Math.min(index, total - 1) : 0
  const card = cards?.[safeIndex]
  return (
    <>
      <div className="epd-wrap">
        {card ? (
          <div className="epd" role="img" aria-label={`墨水屏示意：${label}`}>
            <CardBody card={card} />
          </div>
        ) : (
          <p className="meta">{error || (cards ? '这个插件暂时没有示例卡片' : '正在生成…')}</p>
        )}
      </div>
      {total > 1 && (
        <div className="epd-pager">
          <button
            type="button"
            className="btn compact"
            disabled={safeIndex <= 0}
            onClick={() => setIndex((i) => Math.max(0, i - 1))}
          >
            上一张
          </button>
          <span className="meta">{`第 ${safeIndex + 1} / ${total} 张`}</span>
          <button
            type="button"
            className="btn compact"
            disabled={safeIndex >= total - 1}
            onClick={() => setIndex((i) => Math.min(total - 1, i + 1))}
          >
            下一张
          </button>
        </div>
      )}
      {caption && <p className="meta caption">{caption}</p>}
    </>
  )
}
