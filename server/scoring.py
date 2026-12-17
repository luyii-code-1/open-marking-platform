from decimal import Decimal, ROUND_HALF_UP


def cents(value):
    amount = Decimal(str(value))
    if not amount.is_finite():
        raise ValueError('分值必须为有限数值')
    return int((amount * 100).quantize(Decimal('1'), rounding=ROUND_HALF_UP))


def objective_is_correct(selected, answer, rule=None):
    selected, answer = set(selected), set(answer)
    if not answer:
        return False
    mode = (rule or {}).get('mode', 'exact')
    if mode == 'any_of':
        return len(selected) == 1 and selected <= answer
    return selected == answer


def objective_score(selected, answer, maximum, rule=None):
    selected, answer = set(selected), set(answer)
    rule = rule or {'mode': 'exact'}
    maximum = cents(maximum)
    if rule.get('mode','exact') == 'exact':
        return maximum if selected == answer else 0
    if rule['mode'] == 'any_of':
        return maximum if answer and len(selected) == 1 and selected <= answer else 0
    if rule['mode'] == 'partial':
        if selected - answer:
            return 0
        return maximum if selected == answer else min(maximum, cents(rule.get('partial_points',0))) if selected else 0
    if rule['mode'] == 'proportional':
        if not answer or not selected or (selected - answer):
            return 0
        if selected == answer:
            return maximum
        exact = Decimal(maximum) * Decimal(len(selected)) / Decimal(len(answer))
        rounding = rule.get('rounding', 'exact')
        if rounding == 'exact':
            result = int(exact.quantize(Decimal('1'), rounding=ROUND_HALF_UP))
        elif rounding == 'floor_half':
            result = int(exact // Decimal(50)) * 50
        elif rounding == 'floor_int':
            result = int(exact // Decimal(100)) * 100
        elif rounding == 'round_half':
            result = int((exact / Decimal(50)).quantize(Decimal('1'), rounding=ROUND_HALF_UP)) * 50
        elif rounding == 'round_int':
            result = int((exact / Decimal(100)).quantize(Decimal('1'), rounding=ROUND_HALF_UP)) * 100
        else:
            raise ValueError('不支持的取整方式')
        return max(0, min(maximum, result))
    if rule['mode'] == 'tiered':
        if not answer or not selected or (selected - answer):
            return 0
        if selected == answer:
            return maximum
        scores = rule.get('scores') or {}
        raw = scores.get(str(len(selected)))
        if raw is None:
            return 0
        return max(0, min(maximum, cents(raw)))
    if rule['mode'] == 'per_option':
        if rule.get('wrong_action','deduct')=='zero' and selected-answer:return 0
        return max(0,min(maximum,len(selected & answer)*cents(rule.get('correct_points',1))-len(selected-answer)*cents(rule.get('wrong_penalty',1))))
    raise ValueError('不支持的评分规则')


def final_score(values, mode='single', threshold=0, threshold_inclusive=True):
    if not values:
        return None
    if mode == 'single':
        return values[0]
    if len(values) < 2:
        return None
    difference=abs(values[0]-values[1]);limit=cents(threshold)
    if difference < limit or (threshold_inclusive and difference == limit):
        return int((Decimal(values[0]+values[1])/2).quantize(Decimal('1'),rounding=ROUND_HALF_UP))
    return values[2] if len(values)>2 else None
