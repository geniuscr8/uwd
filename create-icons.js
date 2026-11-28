const fs = require('fs');
const { createCanvas } = require('canvas');

function createIcon(size) {
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  
  // Background
  ctx.fillStyle = '#4F46E5';
  ctx.fillRect(0, 0, size, size);
  
  // White circle
  ctx.fillStyle = 'white';
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size * 0.35, 0, Math.PI * 2);
  ctx.fill();
  
  // Download arrow (simple)
  ctx.fillStyle = '#4F46E5';
  ctx.font = `${size * 0.5}px Arial`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('💾', size / 2, size / 2);
  
  return canvas.toBuffer('image/png');
}

// Create icons
fs.writeFileSync('icon16.png', createIcon(16));
fs.writeFileSync('icon48.png', createIcon(48));
fs.writeFileSync('icon128.png', createIcon(128));
console.log('Icons created successfully');
