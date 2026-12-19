/**
 * The pricing page's hero illustration: an assistant on a laptop screen, with a
 * notification, a reply and the money / mail / calendar it looks after.
 *
 * From unDraw ("AI personal assistant", https://undraw.co — free to use, no
 * attribution required), recoloured onto the theme: every `#hex` fill of the
 * original is a token class here, so the drawing follows light and dark mode
 * and the user's accent, and `scripts/check-theme.ts` stays clean. The mapping:
 * unDraw's accent `#6c63ff` → `accent-primary`; the dark outlines → `border-strong`;
 * white → `bg-elevated` (the screen, and the cut-outs inside accent shapes);
 * the greys → `border-medium`, `border-light`, `bg-tertiary`; and the bell,
 * which the original leaves to the SVG default black, → `fg-secondary`.
 *
 * Decorative — the page says everything it shows — so it is hidden from
 * assistive technology.
 */
export function AssistantIllustration({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 960 556.179"
      aria-hidden
      focusable="false"
      className={className}
    >
      <g transform="translate(-512 -309)">
      <path d="M1056.977,597.719H277.44V87.8a28.554,28.554,0,0,1,28.518-28.51h722.5a28.553,28.553,0,0,1,28.519,28.51Z" transform="translate(326.269 249.71)" className="fill-border-strong"/>
      <rect width="733.682" height="461.51" transform="translate(625.158 343.761)" className="fill-bg-elevated"/>
      <path d="M1118.565,445.838H278.307L224.523,435.6a11.186,11.186,0,0,1-9.083-10.976V413.28h960v11.507a11.218,11.218,0,0,1-8.879,10.932l-48,10.1Z" transform="translate(296.56 419.341)" className="fill-border-medium"/>
      <path d="M632.222,428.083H498.932A12.5,12.5,0,0,1,486.454,415.6v-2.31H644.728v2.31a12.5,12.5,0,0,1-12.478,12.478Z" transform="translate(426.43 419.345)" className="fill-border-strong"/>
      <path d="M8,0H184a8,8,0,0,1,0,16H8A8,8,0,1,1,8,0Z" transform="translate(706 392.999)" className="fill-border-light"/>
      <path d="M8,0h98a8,8,0,0,1,0,16H8A8,8,0,1,1,8,0Z" transform="translate(706 416.999)" className="fill-border-light"/>
      <rect width="228.092" height="228.092" rx="16" transform="translate(879.432 464.168)" className="fill-bg-tertiary"/>
      <g transform="translate(1094.205 427.438)">
      <path d="M882.292,320.535c-4.94,3-13.741,6.752-22.735,2.893l-5.814-2.495,11.651-13.212a56.768,56.768,0,0,1,.075-75.711,55.187,55.187,0,0,1,74.513-7.139,56.711,56.711,0,0,1,14.129,74.351,55.3,55.3,0,0,1-71.818,21.314Z" transform="translate(-850.966 -213.624)" className="fill-accent-primary"/>
      <g transform="translate(25.407 39.835)">
      <path d="M3.855,0H57.184a3.855,3.855,0,1,1,0,7.71H3.855a3.855,3.855,0,1,1,0-7.71Z" transform="translate(0)" className="fill-bg-elevated"/>
      <path d="M3.855,0H57.184a3.855,3.855,0,1,1,0,7.71H3.855a3.855,3.855,0,1,1,0-7.71Z" transform="translate(0 12.85)" className="fill-bg-elevated"/>
      <path d="M3.855,0H39.193a3.855,3.855,0,0,1,0,7.71H3.855a3.855,3.855,0,1,1,0-7.71Z" transform="translate(0 25.7)" className="fill-bg-elevated"/>
      </g>
      </g>
      <g transform="translate(915.638 515.5)">
      <path d="M708.849,371.522c-.519.032-1.037.075-1.549.151-10.408,1.358-18.252,9.585-18.531,19.451s7.078,18.479,17.4,20.353c.512.09,1.023.167,1.542.226A50.77,50.77,0,0,1,708.849,371.522Z" transform="translate(-688.762 -331.71)" className="fill-border-strong"/>
      <ellipse cx="62.773" cy="62.773" rx="62.773" ry="62.773" transform="translate(14.75 0)" className="fill-border-strong"/>
      <ellipse cx="61.518" cy="61.518" rx="61.518" ry="61.518" transform="translate(16.006 1.256)" className="fill-bg-elevated"/>
      <path d="M688.762,371.522c.519.032,1.037.075,1.549.151,10.408,1.358,18.252,9.585,18.531,19.451s-7.079,18.47-17.4,20.349c-.511.09-1.023.167-1.542.226a50.771,50.771,0,0,0-1.14-40.177Z" transform="translate(-553.171 -331.71)" className="fill-border-strong"/>
      <path d="M775.559,379.647H725.053a10.044,10.044,0,1,0,0,20.088h50.506a10.044,10.044,0,1,0,0-20.088Z" transform="translate(-672.782 -329.791)" className="fill-accent-primary"/>
      <g transform="translate(75.978 92.042)">
      <path d="M799.518,480.024a7.617,7.617,0,0,0-4.394-1.413h-28.8a7.564,7.564,0,0,0,0,15.129h28.8a7.476,7.476,0,0,0,1.53-.151,8.311,8.311,0,0,0,1.465-.462,7.562,7.562,0,0,0,1.4-13.1Z" transform="translate(-758.76 -478.611)" className="fill-border-strong"/>
      <ellipse cx="3.841" cy="3.841" rx="3.841" ry="3.841" transform="translate(5.642 3.724)" className="fill-bg-tertiary"/>
      <ellipse cx="3.841" cy="3.841" rx="3.841" ry="3.841" transform="translate(18.123 3.724)" className="fill-bg-tertiary"/>
      <ellipse cx="3.841" cy="3.841" rx="3.841" ry="3.841" transform="translate(30.604 3.724)" className="fill-accent-primary"/>
      </g>
      </g>
      <g transform="translate(847.432 717.442)">
      <path d="M586.79,276.418a32,32,0,0,1-64,0c0-1.014.049-2.013.141-3a32,32,0,0,1,63.859,3Z" transform="translate(-522.79 -244.419)" className="fill-accent-primary"/>
      <path d="M582.258,289.56a7.62,7.62,0,0,0-2.967-2.349,28.833,28.833,0,0,0-4.458-1.464v-8.71a12.689,12.689,0,0,1,6.341,2.891l1.768-3.77a11.694,11.694,0,0,0-3.45-2.132,16.956,16.956,0,0,0-4.377-1.123V268.49h-4.095v4.458a11.213,11.213,0,0,0-4.474,1.5,8.9,8.9,0,0,0-3.032,2.972,7.469,7.469,0,0,0-1.079,3.954,6.76,6.76,0,0,0,1.242,4.231,7.868,7.868,0,0,0,3.091,2.451,28.577,28.577,0,0,0,4.534,1.5v8.347a13.553,13.553,0,0,1-7.544-3.01l-1.768,3.775a13.331,13.331,0,0,0,4.035,2.289,18.53,18.53,0,0,0,5,1.041v4.377h4.095v-4.458a10.6,10.6,0,0,0,6.08-2.788,7.371,7.371,0,0,0,2.267-5.478A6.538,6.538,0,0,0,582.258,289.56ZM571.3,284.825a7.862,7.862,0,0,1-2.727-1.464,2.886,2.886,0,0,1-.965-2.267,3.648,3.648,0,0,1,.987-2.609,4.992,4.992,0,0,1,2.707-1.4Zm6.1,11.542a4.642,4.642,0,0,1-2.571,1.34v-7.18a7.181,7.181,0,0,1,2.571,1.285,2.526,2.526,0,0,1,.884,2.007,3.69,3.69,0,0,1-.884,2.549Z" transform="translate(-540.729 -255.435)" className="fill-bg-elevated"/>
      </g>
      <path d="M586.79,276.418a32,32,0,0,1-64,0c0-1.014.049-2.013.141-3a32,32,0,0,1,63.859,3Z" transform="translate(438.688 473.023)" className="fill-accent-primary"/>
      <path d="M233.228,699.586H203.463a4.966,4.966,0,0,0-4.961,4.961v21.26a4.966,4.966,0,0,0,4.961,4.961h29.764a4.966,4.966,0,0,0,4.961-4.961v-21.26A4.966,4.966,0,0,0,233.228,699.586Zm0,2.835a2.117,2.117,0,0,1,.526.069l-15.405,12.289-15.315-12.314a2.129,2.129,0,0,1,.43-.044Zm0,25.512H203.463a2.129,2.129,0,0,1-2.126-2.126V704.737l16.12,12.961a1.417,1.417,0,0,0,1.772,0l16.124-12.863v20.967A2.129,2.129,0,0,1,233.228,727.933Z" transform="translate(775.132 34.265)" className="fill-bg-elevated"/>
      <path d="M586.79,276.418a32,32,0,0,1-64,0c0-1.014.049-2.013.141-3a32,32,0,0,1,63.859,3Z" transform="translate(552.733 473.023)" className="fill-accent-primary"/>
      <path d="M12505.511,11696.179c-3.038,0-5.51-2.1-5.51-4.678V11672.8c0-2.579,2.472-4.678,5.51-4.678h1.837v-1.56a1.862,1.862,0,0,1,3.674,0v1.56h11.019v-1.56a1.862,1.862,0,0,1,3.674,0v1.56h1.837c3.039,0,5.511,2.1,5.511,4.678v18.705c0,2.58-2.472,4.678-5.511,4.678Zm-1.837-4.678a1.719,1.719,0,0,0,1.837,1.561h22.04a1.719,1.719,0,0,0,1.837-1.561v-10.911h-25.714Zm25.714-14.028v-4.677a1.719,1.719,0,0,0-1.837-1.561h-1.837v1.561a1.862,1.862,0,0,1-3.674,0v-1.561h-11.019v1.561a1.862,1.862,0,0,1-3.674,0v-1.561h-1.837a1.719,1.719,0,0,0-1.837,1.561v4.677Zm-9.182,10.912h-7.627a1.559,1.559,0,0,1,0-3.117h7.9a1.559,1.559,0,1,1,0,3.117Z" transform="translate(-11409.008 -10931.148)" className="fill-bg-elevated"/>
      <path className="fill-fg-secondary" d="M-21388.957-17970.168a6.679,6.679,0,0,1-4.982-2.229,1.677,1.677,0,0,1-.318-1.711,1.67,1.67,0,0,1,1.381-1.066l.184-.01,1.094-1.678h-10.738a1.67,1.67,0,0,1-1.619-1.244,1.674,1.674,0,0,1,.795-1.883c1.289-.73,2.188-2,2.5-8.658a13.388,13.388,0,0,1,6.391-10.8l.418-.242.016-.072a5.026,5.026,0,0,1,4.287-3.832l.3-.027.295-.008a5.025,5.025,0,0,1,4.813,3.584l.076.285.014.072a13.406,13.406,0,0,1,6.729,10.152l.049.48c.295,6.846.98,7.949,1.979,8.705l.279.193.271.166a1.675,1.675,0,0,1,.816,1.789,1.672,1.672,0,0,1-1.447,1.328l-.193.01h-10.742l1.1,1.678a1.664,1.664,0,0,1,1.529.99,1.671,1.671,0,0,1-.283,1.8,6.672,6.672,0,0,1-4.979,2.229Zm13.16-24.475c-1-2.17-1.689-4.859-3.492-6.426a1.672,1.672,0,0,1-.168-2.357v0a1.677,1.677,0,0,1,2.361-.162c2.162,1.875,3.143,4.949,4.342,7.553a1.676,1.676,0,0,1-.82,2.219,1.761,1.761,0,0,1-.7.156,1.678,1.678,0,0,1-1.525-.977Zm-28.23.824a1.688,1.688,0,0,1-.871-.937,1.688,1.688,0,0,1,.049-1.283c1.2-2.6,2.18-5.678,4.348-7.553a1.667,1.667,0,0,1,2.354.162v0a1.669,1.669,0,0,1-.166,2.357c-1.8,1.566-2.494,4.256-3.492,6.426a1.672,1.672,0,0,1-1.521.975A1.724,1.724,0,0,1-21404.027-17993.818Z" transform="translate(22234.811 18468.17)"/>
      </g>
    </svg>
  );
}
