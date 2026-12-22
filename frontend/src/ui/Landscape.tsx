// Original vector landscape for the daily brief.
export function Landscape() {
  const trees = (count: number, start: number, base: number, slope: number, scale: number) =>
    Array.from({ length: count }, (_, i) => {
      const x = i * 6 + start,
        h = (4 + Math.sin(i * 33) * 3 + Math.cos(i * 17) * 2) * scale
      return (
        <use
          href="#fir"
          key={i}
          transform={
            'translate(' +
            x +
            ',' +
            (base - Math.sin(i / 6) * 3 - slope * i) +
            ') scale(' +
            h / 10 +
            ',' +
            h / 6 +
            ')'
          }
        />
      )
    })
  return (
    <svg className="art" viewBox="0 0 660 194" preserveAspectRatio="xMaxYMid slice" aria-hidden>
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor="var(--sky)" />
          <stop offset=".68" stopColor="var(--haze)" />
          <stop offset="1" stopColor="var(--lake)" />
        </linearGradient>
        <linearGradient id="mist" x2="0" y2="1">
          <stop stopColor="#758ee5" />
          <stop offset="1" stopColor="#c4d8ff" />
        </linearGradient>
        <radialGradient id="sun">
          <stop stopColor="#fff8db" />
          <stop offset="1" stopColor="#fff2dd" stopOpacity="0" />
        </radialGradient>
        <path id="fir" d="M0 1h-3l2-4h-1.6l1.9-4h-1.1L0-13l2 6H1l1.8 4H1l2 4Z" />
      </defs>
      <path fill="url(#sky)" d="M0 0h660v194H0z" />
      <circle cx="434" cy="81" r="99" fill="url(#sun)" opacity=".85" />
      <circle cx="434" cy="81" r="30" fill="#fff9eb" />
      <g fill="white" opacity=".55">
        <path d="M174 81q17-5 48-5 36-16 57-4 21-2 35 5l37 3ZM465 52q12-3 26-3 25-13 43-4 15-3 37 5l60 3Z" />
        <path d="M245 97q36-2 82-1l10 2h-96ZM371 74h53l-38 2Z" />
      </g>
      <path
        fill="#c5cefa"
        d="M120 116l116-16 31 5 47-18 24 8 8-2 43 15 27-9 27 3 47-15 31 9 42-12 100 8v49H120Z"
      />
      <path
        fill="url(#mist)"
        opacity=".68"
        d="M134 145l96-27 53-6 55-13 24 7 38 3 12 8 62-16 28-14 50-17 16 6 38-17 54 20v70Z"
      />
      <path
        fill="#eef5ff"
        opacity=".77"
        d="M468 103l34-16 50-17-28 15-12 1-8 8-8-1zM561 79l45-20 21 8-18-3-17 12 4-7Z"
      />
      <path fill="#93aaf4" d="M0 90l157-18 24 10 35 7 45 19 77 6 35 11 27 4 50 14H0Z" />
      <path fill="#6d8adf" opacity=".72" d="M660 74l-61 16-14 7-32 7-17 7-50 6-36 11-68 9 278 8Z" />
      <path fill="#6785df" opacity=".74" d="M2 100l164-8 35 19 40 5 19 9 37 1 49 11 24 6 36 2H0Z" />
      <g fill="var(--lake)">
        <path d="M0 142H660v52H0Z" />
      </g>
      <path
        d="M150 144h445m-387 6h153m8 1h83m-32 7h118m-217 6h123m-131 12h102m-47 10h82"
        stroke="#f8fbff"
        opacity=".62"
      />
      <path d="M490 147h-96l32 2-21 2 42 2-34 3 29 1-13 3 21-1 5-5 29-2Z" fill="#fff5e9" opacity=".73" />
      <g fill="#6686df">
        <path d="M660 106q-49-1-107 23l-100 21h207Z" />
        {trees(33, 484, 147, 1.15, 1)}
      </g>
      <g fill="#4e70cf">
        <path d="M660 132l-60 2-73 19-48 10 181 1Z" />
        {trees(26, 519, 157, 1, 1.8)}
      </g>
      <g fill="#3458b3">
        <path d="M660 127l-54 23-32 7-16 12-65 10-39 15h206Z" />
        {trees(24, 548, 177, 1.65, 3.8)}
        {trees(9, 627, 146, 1.5, 6)}
      </g>
      <g fill="none" stroke="#5365a0" strokeWidth="1.5" strokeLinecap="round">
        <path d="M313 50q5-1 9 3 3-6 10-7M343 39q4 0 6 2 2-4 6-4M351 61q4-1 7 2 3-5 8-5" />
      </g>
    </svg>
  )
}
