; File G-code ngoài (kiểu Inkscape) — hợp lệ với firmware Pico
G21
G90
G0 Z1
G0 F4800
G1 F2400
; khung chữ nhật
G0 X60 Y60
G1 Z0
G1 X260 Y60
G1 X260 Y200
G1 X60 Y200
G1 X60 Y60
G0 Z1
; nửa đường tròn bằng cung I/J
G0 X110 Y130
G1 Z0
G2 X210 Y130 I50 J0
G3 X110 Y130 I-50 J0
G0 Z1
G4 P200
M18
